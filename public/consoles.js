import { consoleUrl, inputFrame, serialReceiver, sizeFrame } from "./console-wire.js";

const $ = (id) => document.getElementById(id);
const devices = [
  [100, "ISP"], [101, "HQ-RTR"], [104, "HQ-SRV"], [106, "HQ-CLI", "vnc"],
  [102, "BR-RTR"], [103, "BR-FW", "vnc"], [105, "BR-SRV"]
];
let user = null;
let wave = 0, opening = false, pageActive = true, authVersion = 0;
const views = new Map();
const status = (message) => { $("notice").textContent = message; };
async function api(action, body, signal) {
  const options = { method:body === undefined ? "GET" : "POST", cache:"no-store", credentials:"same-origin", signal };
  if (body !== undefined) {
    options.headers = { "Content-Type":"application/json" };
    options.body = JSON.stringify(body);
  }
  const response = await fetch("/api/console/" + action, options);
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(result.error || "Запрос не выполнен (" + response.status + ")");
    error.status = response.status;
    throw error;
  }
  return result;
}

function showSession(result) {
  const next = result.tfa ? null : result.user || null;
  const changed = user !== next;
  if (changed) closeAll();
  user = next;
  $("account").hidden = !user;
  $("auth").hidden = !!user;
  $("login").hidden = !!result.tfa;
  $("verify").hidden = !result.tfa;
  $("workbench").hidden = !user;
  $("username-display").textContent = user || "";
  $("password").value = ""; $("otp").value = "";
  status("");
  if (result.tfa) $("otp").focus();
  if (changed && user && pageActive) void connectAll();
}

async function loginAction(event, action, values) {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button[type=submit]");
  if (button.disabled) return;
  button.disabled = true;
  const version = ++authVersion;
  status("Проверяем учётную запись…");
  try {
    const result = await api(action, values);
    if (version === authVersion && pageActive) showSession(result);
  }
  catch (error) {
    if (version !== authVersion || !pageActive) return;
    if (action === "otp" && error.status === 401) {
      const current = await api("session").catch(() => null);
      if (current && version === authVersion && pageActive) showSession(current);
    }
    status(error.message);
  } finally { button.disabled = false; }
}
$("login").addEventListener("submit", (event) => {
  const password = $("password").value;
  $("password").value = "";
  loginAction(event, "login", { username:$("username").value.trim(), password });
});
$("verify").addEventListener("submit", (event) => {
  const otp = $("otp").value;
  $("otp").value = "";
  loginAction(event, "otp", { otp });
});
async function logout() {
  ++authVersion;
  closeAll();
  const controls = [$("logout"), $("cancel-otp")];
  controls.forEach(b => b.disabled = true);
  try { await api("logout", {}); showSession({}); }
  catch (error) { status("Выход не подтверждён: " + error.message); }
  finally { controls.forEach(b => b.disabled = false); }
}
$("logout").addEventListener("click", logout);
$("cancel-otp").addEventListener("click", logout);
function closeAll() {
  ++wave; opening = false;
  for (const view of views.values()) view.close();
}
async function connectAll() {
  if (opening || !user || !pageActive) return;
  opening = true;
  const batch = ++wave;
  const pending = Array.from(views.values(), view => ({ view, revision:view.revision }));
  async function worker() {
    while (batch === wave && pageActive && user && pending.length) {
      const {view, revision} = pending.shift();
      if (view.revision === revision) await view.connect(false);
    }
  }
  try { await Promise.all([worker(), worker()]); }
  finally { if (wave === batch) opening = false; }
}
$("connect-all").addEventListener("click", () => void connectAll());
$("disconnect-all").addEventListener("click", closeAll);
window.addEventListener("pagehide", () => {
  pageActive = false; ++authVersion; closeAll(); user = null;
});
window.addEventListener("pageshow", event => {
  if (event.persisted) { pageActive = true; showSession({}); void readSession(); }
});

function card(id, name, defaultMode = "serial") {
  const row = document.createElement("article");
  row.className = "device";
  row.dataset.vmid = String(id);
  row.innerHTML = '<header><div><h2></h2><p class="state" role="status">Не подключена</p></div><div class="actions"><select><option value="serial">Serial · ttyS0</option><option value="vnc">Экран · VNC</option></select><button class="toggle" type="button">Подключить</button><button class="full" type="button" aria-label="На весь экран" title="На весь экран" hidden>⛶</button></div></header><div class="viewer"></div>';
  row.querySelector("h2").textContent = id + " · " + name;
  const select = row.querySelector("select"), toggle = row.querySelector(".toggle");
  const full = row.querySelector(".full"), host = row.querySelector(".viewer"), label = row.querySelector(".state");
  select.setAttribute("aria-label", "Тип консоли " + name);
  // The Ideco image has no serial device. For the other images VGA is available independently of serial.
  if (id === 103) select.querySelector('[value="serial"]').remove();
  select.value = defaultMode;
  $("devices").append(row);
  let active, revision = 0;
  function close(message = "Не подключена") {
    const prior = active;
    active = null;
    if (prior) {
      prior.controller.abort();
      for (const dispose of prior.disposers.reverse()) {
        try { dispose(); } catch { /* Disconnected viewers can have already disposed themselves. */ }
      }
    }
    full.hidden = true; select.disabled = false;
    toggle.textContent = "Подключить"; label.textContent = message;
    host.replaceChildren();
  }
  views.set(id, { close, connect, get revision() { return revision; } });
  full.addEventListener("click", async () => {
    try { if (document.fullscreenElement === row) await document.exitFullscreen(); else await row.requestFullscreen(); }
    catch { label.textContent = "Браузер не разрешил полноэкранный режим"; }
  });
  toggle.addEventListener("click", () => {
    revision++;
    if (active) close(); else void connect(true);
  });
  async function connect(manual) {
    if (active || !user || !pageActive) return;
    const mode = select.value;
    const entry = { disposers:[], controller:new AbortController() };
    active = entry;
    const current = () => active === entry;
    const fail = (message) => { if (current()) close(message); };
    const ready = () => {
      if (current()) { full.hidden = typeof row.requestFullscreen !== "function"; toggle.textContent = "Отключить"; label.textContent = "Подключена"; }
    };
    select.disabled = true; toggle.textContent = "Отмена"; label.textContent = "Подключение…"; host.className = "viewer " + mode;
    try {
      // Load UI code before requesting a short-lived console ticket.
      const modules = await (mode === "serial"
        ? Promise.all([import("/vendor/xterm/xterm.mjs"), import("/vendor/xterm/addon-fit.mjs")])
        : Promise.all([import("/vendor/novnc/core/rfb.js")]));
      if (!current()) return;
      const link = await api(id + "/open", { mode }, entry.controller.signal);
      if (!current()) return;
      const url = consoleUrl(location.origin, link.wsPath);
      if (mode === "vnc") {
        const RFB = modules[0].default;
        const rfb = new RFB(host, url, { credentials:{ password:link.password }, wsProtocols:["binary"] });
        entry.disposers.push(() => rfb.disconnect());
        rfb.scaleViewport = true; rfb.showDotCursor = true;
        rfb.addEventListener("connect", ready);
        rfb.addEventListener("securityfailure", () => fail("Proxmox отклонил билет VNC"));
        rfb.addEventListener("disconnect", () => fail("Соединение VNC закрыто"));
      } else {
        const [{Terminal}, {FitAddon}] = modules;
        const term = new Terminal({
          cursorBlink:true, cursorStyle:"block", disableStdin:true, fontSize:12, lineHeight:1.18, scrollback:3000,
          fontFamily:'"Cascadia Mono", Consolas, "Liberation Mono", monospace',
          theme:{background:"#050b12",foreground:"#c9d9d2",cursor:"#43dae4",selectionBackground:"#245a66"}
        });
        entry.disposers.push(() => term.dispose());
        const fit = new FitAddon(); term.loadAddon(fit); term.open(host); fit.fit();
        const ws = new WebSocket(url, "binary");
        entry.disposers.push(() => ws.close()); ws.binaryType = "arraybuffer";
        const send = data => { if (current() && ws.readyState === WebSocket.OPEN) ws.send(data); };
        let accepted = false;
        const receive = serialReceiver(() => {
          accepted = true; term.options.disableStdin = false; ready();
          if (manual && current() && document.activeElement === toggle) term.focus();
          send(sizeFrame(term.cols, term.rows));
        }, data => term.write(data));
        ws.onopen = () => { send(link.user + ":" + link.ticket + "\n"); };
        ws.onmessage = event => {
          if (!current()) return;
          try { receive(new Uint8Array(event.data)); } catch (error) { fail(error.message); }
        };
        ws.onerror = () => fail("Ошибка соединения с serial-консолью");
        ws.onclose = () => fail("Соединение serial закрыто");
        term.onData(data => { if (accepted) send(inputFrame(data)); });
        term.onResize(({cols,rows}) => { if (accepted) send(sizeFrame(cols, rows)); });
        const ping = setInterval(() => { if (accepted) send("2"); }, 30000);
        entry.disposers.push(() => clearInterval(ping));
        const observer = new ResizeObserver(() => { if (current()) fit.fit(); });
        observer.observe(host); entry.disposers.push(() => observer.disconnect());
      }
    } catch (error) {
      if (!current()) return;
      fail(error.message);
      if (error.status === 401) { showSession({}); status("Сессия истекла. Войдите снова."); }
    }
  }
}
for (const args of devices) card(...args);
async function readSession() {
  const version = ++authVersion;
  try { const result = await api("session"); if (version === authVersion && pageActive) showSession(result); }
  catch (error) { if (version === authVersion && pageActive) status("Не удалось проверить сессию: " + error.message); }
}
if (location.protocol !== "https:") {
  status("Для входа в Proxmox откройте чекер по HTTPS.");
} else {
  void readSession();
}
