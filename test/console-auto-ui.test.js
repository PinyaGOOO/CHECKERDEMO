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
function browser({session = {}, login = {user:"teacher@pve"}, deny, blockOpens=false} = {}) {
  const opens = [], sockets = [], focus = [], timers = new Map(), pendingOpens = [];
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
  class Terminal {
    options={}; cols=80;rows=24;
    focus(){ focus.push("terminal"); }
    loadAddon(){} open(){} dispose(){} onData(){} onResize(){} write(){}
  }
  class Socket {
    static OPEN=1;
    readyState=1;
    constructor(url) {
      this.url=url; sockets.push(this);
      queueMicrotask(()=>{this.onopen?.(); this.onmessage?.({data:Uint8Array.of(79,75).buffer});});
    }
    send(){} close(){ this.closed=true; this.readyState=3; }
  }
  class RFB extends Element {
    constructor(_host,url) { super(); this.url=url; sockets.push(this); queueMicrotask(()=>this.fire("connect")); }
    disconnect(){ this.closed=true; }
  }
  function reply(status, body={}) { return {status,ok:status<300,json:async()=>body}; }
  async function fetch(url, opts) {
    switch (url) {
    case "/api/console/session": return reply(200,session);
    case "/api/console/login": return reply(200,login);
    case "/api/console/otp": return reply(200,{user:"teacher@pve"});
    case "/api/console/logout": return reply(200,{});
    }
    const vm = Number(url.match(/^\/api\/console\/(\d+)\/open$/)?.[1]);
    assert.ok(expected.includes(vm), "Unexpected endpoint " + url);
    opens.push({vm,mode:JSON.parse(opts.body).mode});
    if (blockOpens) await new Promise(resolve=>pendingOpens.push(resolve));
    if (vm===deny) return reply(403,{error:"Нет права VM.Console"});
    return reply(200,{user:"teacher@pve",ticket:"test",password:"test",wsPath:"/api/console/socket/mock_"+vm});
  }
  const loadViewer = async path => path.includes("novnc") ? {default:RFB} :
    path.includes("addon") ? {FitAddon:class {fit(){}}} : {Terminal};
  runInNewContext(source, {
    wire,fetch,AbortController,Uint8Array,window,loadViewer,
    document:{getElementById:get, createElement:()=>new Element()},
    location:new URL("https://lab.test:8007/consoles.html"),
    WebSocket:Socket,ResizeObserver:class {observe(){} disconnect(){}},
    setTimeout:later,clearTimeout:id=>timers.delete(id),
    setInterval:()=>++serial,clearInterval(){},
    requestAnimationFrame:cb=>later(cb,16),cancelAnimationFrame:id=>timers.delete(id)
  });
  async function settle(ms=2400) {
    for(let i=0;i<ms;i+=50){
      await tick();time+=50;
      for (const [id,t] of timers) if(t.at<=time){ timers.delete(id); t.fn(); }
    }
    await tick();
  }
  return {opens, sockets, focus, get, window, settle, pendingOpens};
}

function assertAllOnce({opens}) {
  assert.deepEqual(opens.map(x=>x.vm).sort((a,b)=>a-b),expected);
  for (const {vm,mode} of opens) assert.equal(mode,vm===103||vm===106 ? "vnc" : "serial");
}

test("an existing Proxmox session automatically opens all seven consoles without stealing focus", async () => {
  const ui = browser({session:{user:"teacher@pve"}});
  await ui.settle();
  assertAllOnce(ui);
  assert.equal(ui.sockets.length,7);
  assert.equal(ui.focus.includes("terminal"),false);
  ui.get("connect-all").click();
  await ui.settle();
  assertAllOnce(ui);
  assert.equal(ui.sockets.filter(s=>s.closed).length,0);
});

test("login and pending second factor do not open consoles; successful OTP starts all seven", async () => {
  const ui = browser({login:{tfa:true}});
  await ui.settle(); assert.equal(ui.opens.length,0);
  ui.get("username").value="teacher@pve";
  ui.get("password").value="demo";
  ui.get("login").fire("submit");
  await ui.settle(); assert.equal(ui.opens.length,0);
  assert.equal(ui.get("verify").hidden,false);
  ui.get("otp").value="123456"; ui.get("verify").fire("submit");
  await ui.settle(); assertAllOnce(ui);
  ui.get("logout").click(); await ui.settle();
  assert.equal(ui.get("workbench").hidden,true);
  assert.ok(ui.sockets.every(s=>s.closed)); assertAllOnce(ui);
});

test("one denied VM does not block the rest or create a background retry loop", async () => {
  const ui = browser({session:{user:"teacher@pve"},deny:102});
  await ui.settle();
  assertAllOnce(ui); assert.equal(ui.sockets.length,6);
  await ui.settle(20000);
  assertAllOnce(ui);
});

test("leaving the page cancels queued/late connections: no sockets open after pagehide", async () => {
  const ui=browser({session:{user:"teacher@pve"},blockOpens:true});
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
  const session={user:"teacher@pve"};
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
