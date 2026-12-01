import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";
import * as wire from "../public/console-wire.js";

const page = file => readFileSync(new URL("../public/" + file, import.meta.url), "utf8");
const source = page("consoles.js")
  .replace(/import\s*\{([^}]+)\}\s*from\s*["']\.\/console-wire\.js["'];/, "const {$1} = wire;")
  .replace(/\bimport\(\s*(["']\/vendor\/[^"']+["'])\s*\)/g, "loadViewer($1)");
const expected = [100,101,102,103,104,105,106];
const tick = () => new Promise(resolve => setImmediate(resolve));

// Evaluate the actual browser entrypoint: auth forms, its open/close state,
// fetch calls and viewer lifecycles run as shipped. Only browser APIs and the
// two terminal rendering libraries are fakes; no PVE network is contacted.
function browser({session = {}, login = {user:"teacher@pam"}, deny, blockOpens=false, blockClaims=false, stale=false, staleLogout=false, assessmentRunning=()=>false} = {}) {
  const opens = [], sockets = [], focus = [], timers = new Map(), pendingOpens = [], pendingClaims = [];
  const calls = [], terminals = [];
  let time = 0, serial = 0;
  const later = (fn, delay=0) => { const id = ++serial; timers.set(id,{fn, at:time + delay}); return id; };
  class Element {
    events = new Map(); parts = new Map(); children=[]; value=""; dataset={}; style={};
    classList = { add(){}, remove(){}, toggle(){} };
    addEventListener(type, cb) { this.events.set(type, [...(this.events.get(type) || []),cb]); }
    fire(type, data={}) { for(const f of this.events.get(type) || []) f({type, currentTarget:this, preventDefault(){},...data}); }
    focus() { focus.push(this); }
    querySelector(s) { if (!this.parts.has(s)) this.parts.set(s,new Element()); return this.parts.get(s); }
    append(el) { this.children.push(el); }
    replaceChildren(...els) { this.children=els; }
    remove() {} setAttribute() {} click() { this.fire("click"); }
  }
  const ids = new Map([...page("consoles.html").matchAll(/\bid="([^"]+)"/g)].map(([,id])=>[id,new Element()]));
  const get = id=>ids.get(id);
  const window = new Element();
  const document = {getElementById:get, createElement:()=>new Element(), activeElement:null,hasFocus:()=>true};
  class Terminal {
    options={}; cols=80;rows=24; textarea=new Element();
    constructor(){ terminals.push(this); }
    focus(){ document.activeElement=this.textarea; focus.push("terminal"); }
    loadAddon(){} open(){} dispose(){} onData(cb){ this.emitData=cb; } onResize(cb){this.emitResize=cb;} write(){}
  }
  class Socket extends Element {
    static OPEN=1;
    readyState=1; sent=[];
    constructor(url) {
      super();
      this.url=url; sockets.push(this);
      queueMicrotask(()=>{this.onopen?.(); this.onmessage?.({data:Uint8Array.of(79,75).buffer});});
    }
    send(data){ this.sent.push(data); }
    close(){ this.closed=true; this.readyState=3; }
    serverClose(code){ this.fire("close",{code}); this.onclose?.({code}); }
  }
  class RFB extends Element {
    constructor(_host,channel) { super(); this.channel=channel; queueMicrotask(()=>this.fire("connect")); }
    disconnect(){ this.channel.close(); }
  }
  function reply(status, body={}) { return {status,ok:status<300,json:async()=>body}; }
  async function fetch(url, opts) {
    calls.push(url);
    switch (url) {
    case "/api/console/session": return reply(200,session);
    case "/api/console/login":
      assert.deepEqual(JSON.parse(opts.body), {username:"teacher",password:"demo"});
      return reply(200,login);
    case "/api/console/otp": return reply(200,{user:"teacher@pam"});
    case "/api/console/logout":
      assert.deepEqual(JSON.parse(opts.body),{center:calls.includes("/api/console/center") ? "page-lease" : null});
      return staleLogout ? reply(409,{error:"Центр заменён",code:"CENTER_REPLACED"}) : reply(200,{});
    case "/api/console/center":
      assert.equal(opts.method,"POST");
      assert.deepEqual(JSON.parse(opts.body),{});
      if (blockClaims) await new Promise(resolve=>pendingClaims.push(resolve));
      return reply(200,{center:"page-lease"});
    }
    const vm = Number(url.match(/^\/api\/console\/(\d+)\/open$/)?.[1]);
    assert.ok(expected.includes(vm), "Unexpected endpoint " + url);
    const {mode,center}=JSON.parse(opts.body);
    opens.push({vm,mode});
    assert.equal(center,"page-lease");
    if (blockOpens) await new Promise(resolve=>pendingOpens.push(resolve));
    if (vm===deny) return reply(403,{error:"Нет права VM.Console"});
    if (stale) return reply(409,{error:"Центр заменён",code:"CENTER_REPLACED"});
    if (assessmentRunning()) return reply(409,{error:"Идёт автопроверка",code:"ASSESSMENT_RUNNING"});
    return reply(200,{user:"teacher@pam",ticket:"test",password:"test",wsPath:"/api/console/socket/mock_"+vm});
  }
  const loadViewer = async path => path.includes("novnc") ? {default:RFB} :
    path.includes("addon") ? {FitAddon:class {fit(){}}} : {Terminal};
  runInNewContext(source, {
    wire,fetch,AbortController,Uint8Array,window,loadViewer,
    document,
    location:new URL("https://lab.test:8007/consoles.html"),
    WebSocket:Socket,ResizeObserver:class {observe(){} disconnect(){}},
    setTimeout:later,clearTimeout:id=>timers.delete(id),
    setInterval:(fn,delay)=>{const id=++serial;timers.set(id,{fn,at:time+delay,every:delay});return id;},
    clearInterval:id=>timers.delete(id),
    requestAnimationFrame:cb=>later(cb,16),cancelAnimationFrame:id=>timers.delete(id)
  });
  async function settle(ms=2400) {
    for(let i=0;i<ms;i+=50){
      await tick();time+=50;
      for (const [id,t] of timers) if(t.at<=time){ if(t.every)t.at=time+t.every;else timers.delete(id); t.fn(); }
    }
    await tick();
  }
  return {opens, sockets, focus, get, window, settle, pendingOpens, pendingClaims, calls, terminals, document};
}

function assertAllOnce({opens}) {
  assert.deepEqual(opens.map(x=>x.vm).sort((a,b)=>a-b),expected);
  for (const {vm,mode} of opens) assert.equal(mode,vm===103||vm===106 ? "vnc" : "serial");
}

test("an existing Proxmox session automatically opens all seven consoles without stealing focus", async () => {
  const form = page("consoles.html").split('<form id="login"')[1].split("</form>")[0];
  assert.match(form, /for="username">Логин<\/label>/);
  assert.doesNotMatch(form, /област|realm|@pam/i);
  const ui = browser({session:{user:"teacher@pam"}});
  await ui.settle();
  assert.equal(ui.get("username-display").textContent, "teacher");
  assertAllOnce(ui);
  assert.equal(ui.sockets.length,7);
  assert.deepEqual(ui.calls.slice(0,2),["/api/console/session","/api/console/center"]);
  assert.equal(ui.focus.includes("terminal"),false);
  ui.get("connect-all").click();
  await ui.settle();
  assertAllOnce(ui);
  assert.equal(ui.sockets.filter(s=>s.closed).length,0);
});

test("login and pending second factor do not open consoles; successful OTP starts all seven", async () => {
  const ui = browser({login:{tfa:true}});
  await ui.settle(); assert.equal(ui.opens.length,0);
  ui.get("username").value="teacher";
  ui.get("password").value="demo";
  ui.get("login").fire("submit");
  await ui.settle(); assert.equal(ui.opens.length,0);
  assert.equal(ui.get("verify").hidden,false);
  assert.equal(ui.calls.includes("/api/console/center"),false);
  ui.get("otp").value="123456"; ui.get("verify").fire("submit");
  await ui.settle(); assertAllOnce(ui);
  ui.get("logout").click(); await ui.settle();
  assert.equal(ui.get("workbench").hidden,true);
  assert.ok(ui.sockets.every(s=>s.closed)); assertAllOnce(ui);
});

test("a pending OTP can still be cancelled without a center", async () => {
  const ui=browser({session:{tfa:true}});
  await ui.settle();
  ui.get("cancel-otp").click();await ui.settle();
  assert.deepEqual(ui.calls,["/api/console/session","/api/console/logout"]);
  assert.equal(ui.get("login").hidden,false);
});

test("one denied VM does not block the rest or create a background retry loop", async () => {
  const ui = browser({session:{user:"teacher@pam"},deny:102});
  await ui.settle();
  assertAllOnce(ui); assert.equal(ui.sockets.length,6);
  await ui.settle(20000);
  assertAllOnce(ui);
});

for (const vmid of [101,103]) test("a takeover on VM "+vmid+" retires the whole old center, including VNC, without reconnecting", async () => {
  const ui=browser({session:{user:"teacher@pam"}});
  await ui.settle();
  const card=ui.get("devices").children.find(el=>el.dataset.vmid===String(vmid));
  const socket=ui.sockets.find(s=>s.url.endsWith("/mock_"+vmid));
  socket.serverClose(4001);
  await ui.settle(20000);
  assert.match(card.querySelector(".state").textContent,/в другом окне/);
  assert.equal(card.querySelector(".toggle").textContent,"Подключить");
  assert.ok(ui.sockets.every(s=>s.closed));
  assert.ok(ui.get("workbench").inert); assert.ok(ui.get("logout").disabled);
  assertAllOnce(ui);
  card.querySelector(".toggle").click();
  ui.get("logout").click(); ui.get("connect-all").click();
  await ui.settle();
  assert.equal(ui.calls.filter(u=>u.endsWith("/center")).length,1);
  assert.equal(ui.calls.includes("/api/console/logout"),false);
  assertAllOnce(ui);
});

test("a stale center response stops outstanding opens and does not request another claim", async () => {
  const ui=browser({session:{user:"teacher@pam"},stale:true});
  await ui.settle();
  assert.ok(ui.opens.length>0 && ui.opens.length<=2);
  const count=ui.calls.length;
  assert.match(ui.get("notice").textContent,/в другом окне/);
  ui.get("connect-all").click();await ui.settle();
  assert.equal(ui.calls.length,count);
});

for (const vmid of [101,103]) test("assessment disconnect on VM "+vmid+" closes all viewers until a manual reconnect without replacing the center", async () => {
  const ui=browser({session:{user:"teacher@pam"}});
  await ui.settle();
  const old=ui.sockets.slice();
  old.find(s=>s.url.endsWith("/mock_"+vmid)).serverClose(4002);
  await ui.settle(20000);
  assert.ok(old.every(s=>s.closed)); assertAllOnce(ui);
  assert.match(ui.get("notice").textContent,/автопроверк/i);
  assert.equal(ui.get("workbench").inert,false);
  assert.equal(ui.get("logout").disabled,false);
  ui.get("connect-all").click(); await ui.settle();
  assert.equal(ui.get("notice").textContent,"");
  assertAllOnce({opens:ui.opens.slice(7)});
  assert.equal(ui.calls.filter(u=>u.endsWith("/center")).length,1);
});

test("assessment in progress cancels the queued ticket requests and does not retry in background",async()=>{
  let busy=true;
  const ui=browser({session:{user:"teacher@pam"},assessmentRunning:()=>busy});
  await ui.settle();
  const attempts=ui.opens.length;
  assert.ok(attempts>=1 && attempts<=2);
  assert.equal(ui.sockets.length,0);
  assert.match(ui.get("notice").textContent,/автопроверк/i);
  busy=false;
  await ui.settle(30000); assert.equal(ui.opens.length,attempts);
  ui.get("connect-all").click(); await ui.settle();
  assertAllOnce({opens:ui.opens.slice(attempts)});
});

test("logout after all old sockets are closed presents the old lease, and a rejected logout leaves the new session alone", async () => {
  const ui=browser({session:{user:"teacher@pam"},staleLogout:true});
  await ui.settle();
  ui.get("disconnect-all").click();
  assert.ok(ui.sockets.every(s=>s.closed));
  ui.get("logout").click();await ui.settle();
  assert.match(ui.get("notice").textContent,/в другом окне/);
  assert.ok(ui.get("logout").disabled);
  assert.ok(ui.get("workbench").inert); assert.equal(ui.get("auth").hidden,true);
  ui.get("logout").click();ui.get("connect-all").click();await ui.settle();
  assert.equal(ui.calls.filter(url=>url.endsWith("/logout")).length,1);
  assertAllOnce(ui);
});

test("leaving before a pending center response cannot activate the departed page", async () => {
  const ui=browser({session:{user:"teacher@pam"},blockClaims:true});
  await ui.settle();
  assert.equal(ui.pendingClaims.length,1); assert.equal(ui.opens.length,0);
  ui.window.fire("pagehide");ui.pendingClaims[0]();
  await ui.settle();assert.equal(ui.opens.length,0);
});

test("idle serial cards send only authentication, changed geometry and termproxy keepalives, never guest input", async () => {
  const ui=browser({session:{user:"teacher@pam"}});await ui.settle();
  const serialSockets=ui.sockets.filter(s=>s.sent.length);
  assert.equal(serialSockets.length,5);
  for (const t of ui.terminals) { t.emitData("\x1b[1;1R"); t.emitData(""); t.emitResize({cols:80,rows:24}); }
  await ui.settle(61000);
  for (const s of serialSockets) assert.deepEqual(s.sent,["teacher@pam:test\n","1:80:24:","2","2"]);
  const t=ui.terminals[0];t.focus();t.emitData("");t.emitData("p");t.emitData("\x1b[1;1R");t.emitResize({cols:90,rows:25});
  assert.deepEqual(serialSockets[0].sent.slice(4),["0:1:p","0:6:\x1b[1;1R","1:90:25:"]);
});

test("leaving the page cancels queued/late connections: no sockets open after pagehide", async () => {
  const ui=browser({session:{user:"teacher@pam"},blockOpens:true});
  await ui.settle();
  assert.ok(ui.opens.length > 0 && ui.opens.length <= 2, "queue must limit simultaneous ticket requests");
  ui.window.fire("pagehide");
  const before=ui.opens.length;
  ui.pendingOpens.splice(0).forEach(release=>release());
  await ui.settle();
  assert.equal(ui.opens.length,before);
  assert.equal(ui.sockets.length,0);
});

test("returning from browser history checks the current session instead of reusing expired access", async () => {
  const session={user:"teacher@pam"};
  const ui=browser({session});
  await ui.settle(); assertAllOnce(ui);
  ui.window.fire("pagehide", {persisted:true});
  session.user=null;
  ui.window.fire("pageshow", {persisted:true});
  await ui.settle();
  assertAllOnce(ui);
  assert.equal(ui.get("workbench").hidden,true);
  assert.ok(ui.sockets.every(s=>s.closed));
});
