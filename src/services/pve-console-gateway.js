// Only PVE's user-ticket and VM.Console APIs. No shell processes, API tokens or
// operator credentials. VM credentials (if required) are entered in the guest.
import https from "node:https";
import { randomBytes, createHash } from "node:crypto";
import { hostname } from "node:os";
import { readFileSync } from "node:fs";

const COOKIE = "__Host-CheckerConsole";
const MIN = 60000, MAX_BODY = 8192, GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const nonce = () => randomBytes(32).toString("base64url");
const fault = (status, message) => Object.assign(new Error(message), { status });
const centerReplaced = () => Object.assign(fault(409, "Управление консолями передано другой вкладке. Откройте центр заново."), {code:"CENTER_REPLACED"});
const assessmentRunning = () => Object.assign(fault(409, "Консоли отключены автопроверкой. Подключитесь после её завершения."), {code:"ASSESSMENT_RUNNING"});
// RFC 6455 private close codes 4001 (takeover) and 4002 (assessment).
const replacedFrame = Buffer.from([0x88, 2, 0x0f, 0xa1]);
const assessmentFrame = Buffer.from([0x88, 2, 0x0f, 0xa2]);
const PVE_ERROR = "Proxmox недоступен либо не прошёл проверку TLS";
const cookie = (id, age) => `${COOKIE}=${id}; Path=/; Max-Age=${age}; Secure; HttpOnly; SameSite=Strict`;
const isOrigin = req => !!req.socket.encrypted && !!req.headers.host && req.headers.origin === "https://" + req.headers.host;
const sessionId = req => (req.headers.cookie || "").split(/;\s*/).find(x => x.startsWith(COOKIE + "="))?.slice(COOKIE.length + 1);
const api = "/api2/json";

function tls() {
  return { hostname:"127.0.0.1", port:8006, rejectUnauthorized:true, minVersion:"TLSv1.2",
    ca:readFileSync("/etc/pve/pve-root-ca.pem"), agent:false };
}
async function body(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] || "")) throw fault(415, "Ожидается JSON");
  let bytes = 0, chunks = [];
  for await (const chunk of req) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > MAX_BODY) throw fault(413, "Слишком большой запрос");
    chunks.push(Buffer.from(chunk));
  }
  try {
    const obj = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (obj && typeof obj === "object" && !Array.isArray(obj)) return obj;
  } catch { /* do not quote the body */ }
  throw fault(400, "Некорректный запрос");
}
async function requestPve(path, fields, session) {
  const form = new URLSearchParams(fields).toString();
  return new Promise((resolve, reject) => {
    const r = https.request({...tls(), method:"POST", path:api + path, headers:{
      "content-type":"application/x-www-form-urlencoded", "content-length":Buffer.byteLength(form),
      ...(session && {cookie:"PVEAuthCookie=" + session.ticket, CSRFPreventionToken:session.csrf})
    }}, response => {
      let n = 0, chunks = [];
      response.on("error", reject);
      response.on("data", chunk => {
        n += chunk.length;
        if (n > 512 * 1024) return r.destroy(new Error(PVE_ERROR));
        chunks.push(chunk);
      });
      response.on("end", () => {
        const code = response.statusCode;
        if (code === 401) return reject(fault(401, "Proxmox отклонил вход или срок сессии истёк"));
        if (code === 403) return reject(fault(403, "В Proxmox нет права VM.Console для этой машины"));
        if (code < 200 || code >= 300) return reject(fault(502, "Proxmox не открыл консоль или отказал в запросе"));
        try { const data = JSON.parse(Buffer.concat(chunks).toString("utf8")).data; if (!data) throw Error(); resolve(data); }
        catch { reject(fault(502, "Proxmox не вернул ожидаемый ответ")); }
      });
    });
    r.on("error", () => reject(fault(502, PVE_ERROR)));
    r.setTimeout(12000, () => r.destroy(new Error("timeout")));
    r.end(form);
  });
}
function handshake(path, ticket, headers) {
  const r = https.request({...tls(), path:api + path, method:"GET",
    headers:{...headers,cookie:"PVEAuthCookie=" + ticket}});
  r.setTimeout(12000, () => r.destroy(new Error("timeout")));
  return r;
}
function json(res, code, payload, headers={}) {
  res.writeHead(code, {"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store",...headers});
  res.end(JSON.stringify(payload));
}
function deny(socket, code) {
  if (!socket.destroyed) socket.end(`HTTP/1.1 ${code} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export function createPveConsoleGateway({ assessmentBusy = () => false, request = requestPve,
  openUpgrade = handshake, now = Date.now, node = hostname().split(".")[0] } = {}) {
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(node)) throw new Error("Некорректное имя узла Proxmox");
  const sessions = new Map(), handles = new Map(), serialLocks = new Map(), attempts = new Map();
  let assessmentGeneration = 0;

  function release(h, closeFrame) {
    if (handles.get(h.id) !== h) return;
    handles.delete(h.id);
    if (serialLocks.get(h.vmid) === h.id) serialLocks.delete(h.vmid);
    sessions.get(h.owner)?.handles.delete(h.id);
    h.cancel?.(closeFrame);
  }
  function retireCenter(s, closeFrame) {
    s.center = null;
    for (const id of [...s.handles]) { const h = handles.get(id); if (h) release(h, closeFrame); }
  }
  function revoke(id) {
    const s = sessions.get(id);
    if (s) retireCenter(s);
    sessions.delete(id);
  }
  function reap() {
    const t = now();
    for (const [id,s] of sessions) if (s.until <= t) revoke(id);
    for (const h of handles.values()) if (!h.used && h.until <= t) release(h);
    for (const [ip,v] of attempts) if (v.until <= t) attempts.delete(ip);
  }
  const sweep = setInterval(reap, 5000); sweep.unref();
  // Called synchronously immediately before the server marks the run active.
  // Check all owners before disconnecting any of them; never touch external PVE clients.
  function prepareAssessment(req) {
    if (req.headers["sec-fetch-site"] === "cross-site" || (req.headers.origin !== undefined && !isOrigin(req))) {
      throw fault(403,"Неверный источник запроса");
    }
    reap();
    const count = handles.size;
    if (count) {
      if (!isOrigin(req)) throw fault(403,"Запустите автопроверку со страницы Checker по HTTPS");
      const s = sessions.get(sessionId(req));
      if (!s || s.tfa) throw fault(401,"Войдите в центр консолей и повторите запуск автопроверки");
      for (const h of handles.values()) {
        if (s.user !== "root@pam" && sessions.get(h.owner)?.user !== s.user) {
          throw fault(403,"Есть консоли другой учётной записи. Для их отключения запустите автопроверку под root.");
        }
      }
    }
    ++assessmentGeneration;
    for (const h of handles.values()) release(h, assessmentFrame);
    return count;
  }
  function allowAttempt(ip) {
    if (!attempts.has(ip) && attempts.size >= 2048) throw fault(429, "Слишком много попыток. Попробуйте позже");
    const a = attempts.get(ip) || {until:now() + MIN, n:0};
    attempts.set(ip,a);
    if (++a.n > 10) throw fault(429, "Слишком много попыток. Попробуйте через минуту");
  }
  async function handle(req,res) {
    const path = req.url;
    if (!path?.startsWith("/api/console/")) return false;
    try {
      reap();
      if (!req.socket.encrypted) throw fault(426, "Консоли доступны только по HTTPS");
      const id = sessionId(req), s = sessions.get(id);
      if (req.method === "GET" && path === "/api/console/session") {
        json(res,200,{user:s && !s.tfa ? s.user : null, ...(s?.tfa ? {tfa:true} : {})}); return true;
      }
      if (req.method !== "POST") throw fault(404,"Не найдено");
      if (!isOrigin(req)) throw fault(403,"Неверный источник запроса");
      if (path === "/api/console/logout") {
        const {center} = await body(req);
        // Tabs share cookies. A displaced page (even one with no live socket to
        // receive the close notification) must not log the new center out.
        if (!s || sessions.get(id) !== s) { json(res,200,{user:null}); return true; }
        if ((s.center || center) && s.center !== center) throw centerReplaced();
        revoke(id); json(res,200,{user:null},{"Set-Cookie":cookie("",0)}); return true;
      }
      if (path === "/api/console/login" || path === "/api/console/otp") {
        allowAttempt(req.socket.remoteAddress || "");
        if (sessions.size >= 512) throw fault(503, "Слишком много активных сессий");
        const input = await body(req);
        let fields;
        if (path.endsWith("/otp")) {
          if (!s?.tfa) throw fault(401,"Начните вход заново");
          if (typeof input.otp !== "string" || !/^\d{6,8}$/.test(input.otp)) throw fault(400,"Введите код TOTP");
          fields = {username:s.user,password:"totp:" + input.otp, "tfa-challenge":s.ticket};
        } else {
          // Accept an existing password-manager entry too, but never let the
          // client choose which Proxmox identity provider receives a password.
          const login = typeof input.username === "string" ? input.username.trim().replace(/@pam$/, "") : "";
          if (!/^[^\s@:/!\\\x00-\x1f\x7f]{1,100}$/.test(login) ||
              typeof input.password !== "string" || !input.password || input.password.length > 1024) throw fault(400,"Введите логин и пароль");
          fields = {username:login + "@pam", password:input.password, "new-format":"1"};
        }
        const data = await request("/access/ticket", fields);
        if (typeof data.ticket !== "string" || !data.ticket.startsWith("PVE:") || data.username !== fields.username ||
            typeof data.CSRFPreventionToken !== "string") throw fault(502,"Некорректный ответ Proxmox");
        const tfa = !!data.NeedTFA || data.ticket.startsWith("PVE:!tfa!");
        if (!tfa && /[;\s\x00-\x1f]/.test(data.ticket)) throw fault(502,"Некорректный ответ Proxmox");
        const sid = nonce(), age = tfa ? 120 : 3600;
        revoke(id);
        sessions.set(sid,{user:data.username,ticket:data.ticket,csrf:data.CSRFPreventionToken,tfa,
          until:now() + age * 1000,handles:new Set()});
        json(res,200,tfa ? {tfa:true} : {user:data.username},{"Set-Cookie":cookie(sid,age)}); return true;
      }
      if (path === "/api/console/center") {
        if (!s || s.tfa) throw fault(401,"Войдите в Proxmox");
        await body(req);
        if (sessions.get(id) !== s || s.until <= now()) throw fault(401,"Сессия истекла");
        // A page claims the workbench exactly once, not whenever a tile retries.
        // root@pam is PVE's superuser; its takeover is local to this Checker.
        for (const prior of sessions.values()) {
          if (prior.center && (prior.user === s.user || s.user === "root@pam")) retireCenter(prior, replacedFrame);
        }
        s.center = nonce();
        json(res,200,{center:s.center}); return true;
      }
      const m = /^\/api\/console\/(10[0-6])\/open$/.exec(path);
      if (!m) throw fault(404,"Не найдено");
      if (!s || s.tfa) throw fault(401,"Войдите в Proxmox");
      if (assessmentBusy()) throw assessmentRunning();
      const generation = assessmentGeneration;
      const vmid = Number(m[1]), {mode,center} = await body(req);
      if (sessions.get(id) !== s || s.until <= now()) throw fault(401,"Сессия истекла");
      if (!s.center || center !== s.center) throw centerReplaced();
      if (mode !== "serial" && mode !== "vnc") throw fault(400,"Неизвестный тип консоли");
      if (assessmentBusy() || generation !== assessmentGeneration) throw assessmentRunning();
      if (mode === "serial" && serialLocks.has(vmid)) throw fault(409,"Serial-консоль уже занята");
      if (s.handles.size >= 10 || handles.size >= 128) throw fault(429,"Слишком много открытых консолей");
      const h = {id:nonce(),owner:id,vmid,until:now() + 20000,used:false};
      handles.set(h.id,h); s.handles.add(h.id);
      if (mode === "serial") serialLocks.set(vmid,h.id);
      try {
        const route = `/nodes/${node}/qemu/${vmid}/`;
        const r = await request(route + (mode === "serial" ? "termproxy" : "vncproxy"),
          mode === "serial" ? {serial:"serial0"} : {websocket:"1","generate-password":"1"}, s);
        if (sessions.get(id) !== s || s.until <= now()) throw fault(401,"Сессия истекла");
        if (center !== s.center) throw centerReplaced();
        if (assessmentBusy() || generation !== assessmentGeneration) throw assessmentRunning();
        if (handles.get(h.id) !== h) throw fault(409,"Время подключения истекло");
        const port = Number(r.port);
        if (!Number.isInteger(port) || port < 5900 || port > 5999 || typeof r.ticket !== "string" || !r.ticket ||
            r.ticket.length > 512 || r.user !== s.user) throw fault(502,"Proxmox не выдал билет консоли");
        h.path = route + "vncwebsocket?" + new URLSearchParams({port:String(port),vncticket:r.ticket});
        h.until = now() + 10000;
        json(res,200,{user:r.user,ticket:r.ticket,password:r.password || r.ticket,wsPath:"/api/console/socket/" + h.id});
      } catch (e) { release(h); throw e; }
    } catch (e) { json(res,e.status || 502,{error:e.status ? e.message : PVE_ERROR,...(["CENTER_REPLACED","ASSESSMENT_RUNNING"].includes(e.code) ? {code:e.code} : {})}); }
    return true;
  }

  function upgrade(req,socket,head) {
    reap();
    if (!isOrigin(req)) return deny(socket,403);
    const m = /^\/api\/console\/socket\/([A-Za-z0-9_-]{43})$/.exec(req.url);
    if (!m) return deny(socket,404);
    const id = sessionId(req), s = sessions.get(id), h = handles.get(m[1]);
    if (!s || s.tfa) return deny(socket,401);
    if (!h || h.owner !== id || !h.path || h.used) return deny(socket,403);
    const key = req.headers["sec-websocket-key"], protocols = req.headers["sec-websocket-protocol"];
    if (req.method !== "GET" || req.headers.upgrade?.toLowerCase() !== "websocket" ||
        req.headers["sec-websocket-version"] !== "13" || !/^[A-Za-z0-9+/]{22}==$/.test(key || "") ||
        (protocols && !protocols.split(/,\s*/).includes("binary"))) return deny(socket,400);
    h.used = true; socket.pause();
    let up, peer, upgraded = false;
    const finish = () => { if (handles.get(h.id) === h) release(h); };
    h.cancel = closeFrame => {
      if (peer) { socket.unpipe?.(peer); peer.unpipe?.(socket); }
      up?.destroy(); peer?.destroy();
      if (closeFrame && upgraded && !socket.destroyed) {
        socket.end(closeFrame);
        if (!socket.destroyed) socket.setTimeout(1000, () => socket.destroy());
      } else socket.destroy();
    };
    socket.once("close",finish); socket.once("error",finish); socket.once("end",finish);
    try {
      up = openUpgrade(h.path,s.ticket,{"Connection":"Upgrade","Upgrade":"websocket",
        "Sec-WebSocket-Version":"13","Sec-WebSocket-Key":key,"Sec-WebSocket-Protocol":"binary"});
      up.once("upgrade",(response,stream,extra) => {
        peer = stream;
        const accept = createHash("sha1").update(key + GUID).digest("base64");
        if (handles.get(h.id) !== h) return stream.destroy();
        if (response.statusCode !== 101 || response.headers["sec-websocket-accept"] !== accept ||
            (response.headers["sec-websocket-protocol"] && response.headers["sec-websocket-protocol"] !== "binary")) return finish();
        stream.setTimeout(0); up.setTimeout(0);
        socket.setKeepAlive?.(true, 30000); stream.setKeepAlive?.(true, 30000);
        stream.once("error",finish); stream.once("end",finish); stream.once("close",finish);
        socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: " + accept +
          (protocols ? "\r\nSec-WebSocket-Protocol: binary" : "") + "\r\n\r\n");
        upgraded = true;
        if (head?.length) stream.write(head);
        if (extra?.length) socket.write(extra);
        socket.pipe(stream); stream.pipe(socket); socket.resume();
      });
      up.once("response",response => { response.resume(); finish(); }); up.once("error",finish); up.end();
    } catch { finish(); }
  }
  return {handle, upgrade, prepareAssessment, routerBusy:() => { reap(); return serialLocks.has(101) || serialLocks.has(102); },
    close:() => { clearInterval(sweep); for (const id of sessions.keys()) revoke(id); }};
}
