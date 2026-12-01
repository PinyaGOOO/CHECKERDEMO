import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { createPveConsoleGateway } from "../src/services/pve-console-gateway.js";

const origin = "https://checker.test:8007", good = {username:"teacher@pve",ticket:"PVE:teacher@pve:abc",CSRFPreventionToken:"csrf"};
function harness(t, opts={}) {
  const calls = [];
  const gateway = createPveConsoleGateway({node:"lab",request:async (...args) => {
    calls.push(args);
    if (args[0] === "/access/ticket") return good;
    return {user:"teacher@pve",port:"5901",ticket:"PVEVNC:test",password:"temporary-vnc"};
  },...opts});
  t.after(() => gateway.close());
  async function http(path, {method="POST",cookie,body={},headers={},encrypted=true}={}) {
    const req = Object.assign(Readable.from([JSON.stringify(body)]),{method,url:"/api/console/" + path,
      headers:{host:"checker.test:8007",origin,cookie,"content-type":"application/json",...headers},
      socket:{encrypted,remoteAddress:"192.0.2.2"}});
    const res = {writeHead(status,headers){this.status=status;this.headers=headers;},end(text){this.json=JSON.parse(text);}};
    await gateway.handle(req,res); return res;
  }
  async function login() {
    const r = await http("login",{body:{username:"teacher@pve",password:"fixture"}});
    assert.equal(r.status,200); return r.headers["Set-Cookie"].split(";")[0];
  }
  return {gateway,http,login,calls};
}

test("no auto-login, no credentials over HTTP, cross-origin or generic PVE proxy", async t => {
  const {http,calls} = harness(t);
  assert.deepEqual((await http("session",{method:"GET"})).json,{user:null});
  assert.equal((await http("login",{encrypted:false})).status,426);
  assert.equal((await http("login",{headers:{origin:"https://other.invalid"}})).status,403);
  assert.equal((await http("login",{headers:{origin:undefined}})).status,403);
  assert.equal((await http("100/open")).status,401);
  assert.equal((await http("../api2/json/nodes/lab/shell")).status,404);
  assert.deepEqual(calls,[]);
});
test("ticket stays server-side; ACL-checked fixed routes only; serial reservation expires", async t => {
  let time=0, busy=false;
  const {gateway,http,login,calls} = harness(t,{now:()=>time,assessmentBusy:()=>busy});
  const cookie = await login();
  assert.ok(!cookie.includes("teacher") && !cookie.includes("PVE:"));
  assert.deepEqual((await http("session",{method:"GET",cookie})).json,{user:"teacher@pve"});
  const open = (id,mode="serial") => http(id+"/open",{cookie,body:{mode,node:"other.invalid"}});
  assert.equal((await open(107)).status,404);
  busy=true; assert.equal((await open(101)).status,409);
  busy=false;
  const r = await open(101);
  assert.equal(r.status,200); assert.ok(!r.json.wsPath.includes("PVEVNC")); assert.ok(gateway.routerBusy());
  assert.equal((await open(101)).status,409);
  assert.deepEqual(calls[1].slice(0,2),["/nodes/lab/qemu/101/termproxy",{serial:"serial0"}]);
  assert.equal(calls[1][2].ticket,good.ticket);
  time+=11_000;
  assert.equal(gateway.routerBusy(),false);
  assert.equal((await open(103,"vnc")).json.password,"temporary-vnc");
  assert.deepEqual(calls[2].slice(0,2),["/nodes/lab/qemu/103/vncproxy",{websocket:"1","generate-password":"1"}]);
  assert.equal((await http("logout",{cookie})).status,200);
  assert.equal((await open(103)).status,401);
});
test("TFA challenge is not a session and must be satisfied upstream", async t => {
  const calls=[];
  const {http} = harness(t,{request:async(path,fields) => {
    calls.push(fields);
    return calls.length===1 ? {...good,NeedTFA:1,ticket:"PVE:!tfa!challenge"} : good;
  }});
  const r=await http("login",{body:{username:"teacher@pve",password:"fixture"}});
  assert.deepEqual(r.json,{tfa:true}); const cookie=r.headers["Set-Cookie"].split(";")[0];
  assert.equal((await http("101/open",{cookie,body:{mode:"serial"}})).status,401);
  const otp=await http("otp",{cookie,body:{otp:"123456"}});
  assert.equal(otp.status,200); assert.deepEqual(calls[1],{username:"teacher@pve",password:"totp:123456","tfa-challenge":"PVE:!tfa!challenge"});
  assert.deepEqual((await http("session",{method:"GET",cookie})).json,{user:null});
});
test("VM.Console denial is reported without a ticket or leaked serial lock", async t => {
  const {gateway,login,http}=harness(t,{request:async path=>{
    if (path==="/access/ticket") return good;
    throw Object.assign(new Error("Нет права VM.Console"),{status:403});
  }});
  const cookie=await login();
  assert.equal((await http("102/open",{cookie,body:{mode:"serial"}})).status,403);
  assert.equal(gateway.routerBusy(),false);
});

class Wire extends EventEmitter {
  data=""; destroyed=false;
  write(text) {this.data+=text;}
  end(text) {this.data+=text || "";this.destroy();}
  destroy() {if(!this.destroyed){this.destroyed=true;this.emit("close");}}
  setTimeout() {} pause() {} resume() {} pipe() {}
}
test("WSS checks origin, owner and one-time handle; logout ends active connection", async t => {
  let upstream;
  const {gateway,http,login} = harness(t,{openUpgrade:(path,ticket,headers)=>{
    assert.match(path,/^\/nodes\/lab\/qemu\/101\/vncwebsocket\?port=5901&vncticket=/);
    assert.equal(ticket,good.ticket); assert.equal(headers.cookie,undefined);
    upstream = new Wire(); return upstream;
  }});
  const a=await login(), b=await login();
  const {wsPath}= (await http("101/open",{cookie:a,body:{mode:"serial"}})).json;
  const key=Buffer.alloc(16,7).toString("base64");
  function ws(cookie,originHeader=origin) {
    const sock=new Wire();
    gateway.upgrade({socket:{encrypted:true},url:wsPath,method:"GET",headers:{host:"checker.test:8007",origin:originHeader,
      cookie,upgrade:"websocket","sec-websocket-version":"13","sec-websocket-key":key,"sec-websocket-protocol":"binary"}},sock,Buffer.alloc(0));
    return sock;
  }
  assert.match(ws(b).data,/403/); assert.match(ws(a,"https://other.invalid").data,/403/);
  const sock=ws(a), peer=new Wire();
  upstream.emit("upgrade",{statusCode:101,headers:{"sec-websocket-accept":createHash("sha1")
    .update(key+"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64"),"sec-websocket-protocol":"binary"}},peer,Buffer.alloc(0));
  assert.match(sock.data,/101 Switching Protocols/); assert.match(ws(a).data,/403/);
  await http("logout",{cookie:a}); assert.equal(sock.destroyed,true); assert.equal(peer.destroyed,true); assert.equal(gateway.routerBusy(),false);
});
