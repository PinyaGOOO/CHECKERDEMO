// Host-side prerequisite only. No serial commands or changes to student answers.
import {execFile} from "node:child_process";
import {stat} from "node:fs/promises";
import {promisify} from "node:util";
import {pathToFileURL} from "node:url";

const exec = promisify(execFile);
const linux = new Set(["100", "104", "105", "106"]);
export function linuxIds(value, allowEmpty = false) {
  const ids = String(value).trim().split(/\s+/).filter(Boolean);
  if ((!ids.length && !allowEmpty) || ids.some(id => !linux.has(id)) || new Set(ids).size !== ids.length)
    throw Error("Допустимы только Linux VM 100, 104, 105, 106 без повторов");
  return ids;
}

function agentConfig(config) { return /^agent:\s*([^\n]*)$/m.exec(config)?.[1]?.trim() || ""; }
function enabled(agent) { return /(?:^|,)(?:enabled=)?1(?:$|,)/.test(agent); }
function enable(agent) {
  const options = agent.split(",").filter(v => v && !/^(?:enabled=)?[01]$/.test(v));
  return ["enabled=1", ...options].join(",");
}
function rest(config) {
  return config.split("\n").filter(l => l && !/^(?:agent|digest):/.test(l)).sort().join("\n");
}
function state(qm, id) { return qm("status", id).then(s => s.trim()); }
async function configs(qm, id) {
  const current = await qm("config", id, "--current", "1"), desired = await qm("config", id);
  return {current, desired, from:agentConfig(current), to:agentConfig(desired)};
}
function safeToApply(id, pair) {
  if (rest(pair.current)!==rest(pair.desired) || /^(?:lock:|template:\s*1\s*$)/m.test(pair.current))
    throw Error(`VM ${id}: блокировка, шаблон или другие pending-изменения; разберите их вручную`);
}

export async function prepare({guests, approved = "", qm, channel, log = () => {}}) {
  const ids = linuxIds(guests), restarts = new Set(linuxIds(approved, true));
  if ([...restarts].some(id => !ids.includes(id)))
    throw Error("QGA_RESTART_VMIDS должен быть подмножеством QGA_GUEST_VMIDS");
  const running=[], needs=[];
  for (const id of ids) {
    const status = await state(qm,id);
    if (status==="status: stopped") { log(`VM ${id}: была выключена, пропускаем`); continue; }
    if (status!=="status: running") throw Error(`VM ${id}: состояние не позволяет подготовку`);
    const conf=await configs(qm,id);
    if (enabled(conf.from) && !enabled(conf.to)) throw Error(`VM ${id}: агент запланирован к отключению`);
    running.push(id);
    if (enabled(conf.from) && await channel(id)) continue;
    safeToApply(id,conf);
    needs.push({id,conf});
  }
  // Stage only the one requested property. A pending "enabled=1" must not
  // be mistaken for an active virtio channel or cause a second qm set.
  for (const {id,conf} of needs) {
    if (enabled(conf.to)) continue;
    const fresh=await configs(qm,id);
    if (await state(qm,id)!=="status: running" || fresh.current!==conf.current || fresh.desired!==conf.desired)
      throw Error(`VM ${id}: состояние или конфигурация изменились, повторите проверку`);
    await qm("set",id,"--agent",enable(fresh.to));
    log(`VM ${id}: включено в конфигурации, работающий процесс ещё не подтверждён`);
  }
  const missing=needs.filter(({id})=>!restarts.has(id)).map(({id})=>id);
  if (missing.length) throw Error(`Требуется полное штатное выключение и запуск VM: ${missing.join(", ")}. Ни одна VM не перезапущена. Сохраните работу и согласуйте окно; QGA_RESTART_VMIDS разрешает перезапуск по конкретным VMID.`);
  for (const {id,conf} of needs) {
    const fresh=await configs(qm,id);
    safeToApply(id,fresh);
    if (!enabled(fresh.to) || rest(fresh.current)!==rest(conf.current) || await state(qm,id)!=="status: running")
      throw Error(`VM ${id}: изменилась конфигурация или состояние, перезапуск отменён`);
    if (enabled(fresh.from) && await channel(id)) continue;
    log(`VM ${id}: согласованный штатный shutdown/start; принудительное выключение запрещено`);
    await qm("shutdown",id,"--timeout","120","--forceStop","0");
    if (await state(qm,id)!=="status: stopped") throw Error(`VM ${id}: не остановилась штатно`);
    await qm("start",id);
    const current=await qm("config",id,"--current","1");
    if (await state(qm,id)!=="status: running" || !enabled(agentConfig(current)) || !(await channel(id)))
      throw Error(`VM ${id}: после запуска не появился активный канал QGA`);
  }
  return running;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const ids=await prepare({guests:process.env.QGA_GUEST_VMIDS ?? "100 104 105 106",
      approved:process.env.QGA_RESTART_VMIDS ?? "", log:m=>console.error("[qga]",m),
      qm: async (...args) => {
        try { return (await exec("qm",args,{timeout:args[0]==="shutdown"?135000:60000,maxBuffer:2**21})).stdout; }
        catch { throw Error(`qm ${args[0]} VM ${args[1]}: ошибка, подготовка остановлена`); }
      }, channel: async id => (await stat(`/run/qemu-server/${id}.qga`).catch(()=>null))?.isSocket()===true});
    console.log(ids.join(" "));
  } catch (e) { console.error("[qga]", e.message); process.exitCode=1; }
}
