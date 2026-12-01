import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { createPveConsoleGateway } from "../src/services/pve-console-gateway.js";

const origin = "https://checker.test:8007", good = {username:"teacher@pam",ticket:"PVE:teacher@pam:abc",CSRFPreventionToken:"csrf"};
function harness(t, opts={}) {
  const calls = [];
  const gateway = createPveConsoleGateway({node:"lab",request:async (...args) => {
    calls.push(args);
    if (args[0] === "/access/ticket") return good;
    return {user:good.username,port:"5901",ticket:"PVEVNC:test",password:"temporary-vnc"};
  },...opts});
  t.after(() => gateway.close());
  async function http(path, {method="POST",cookie,body={},headers={},encrypted=true}={}) {
    const req = Object.assign(Readable.from([JSON.stringify(body)]),{method,url:"/api/console/" + path,
      headers:{host:"checker.test:8007",origin,cookie,"content-type":"application/json",...headers},
      socket:{encrypted,remoteAddress:"192.0.2.2"}});
    const res = {writeHead(status,headers){this.status=status;this.headers=headers;},end(text){this.json=JSON.parse(text);}};
    await gateway.handle(req,res); return res;
  }
  async function login(username="teacher") {
    const r = await http("login",{body:{username,password:"fixture"}});
    assert.equal(r.status,200); return r.headers["Set-Cookie"].split(";")[0];
  }
  async function enter(cookie) {
    const r=await http("center",{cookie});
    assert.equal(r.status,200); assert.match(r.json.center,/^[A-Za-z0-9_-]{43}$/);
    return r.json.center;
  }
  return {gateway,http,login,enter,calls};
}

test("no auto-login, no credentials over HTTP, cross-origin or generic PVE proxy", async t => {
  const {http,calls} = harness(t);
  assert.deepEqual((await http("session",{method:"GET"})).json,{user:null});
  assert.equal((await http("login",{encrypted:false})).status,426);
  assert.equal((await http("login",{headers:{origin:"https://other.invalid"}})).status,403);
  assert.equal((await http("login",{headers:{origin:undefined}})).status,403);
  assert.equal((await http("100/open")).status,401);
  assert.equal((await http("center")).status,401);
  assert.equal((await http("../api2/json/nodes/lab/shell")).status,404);
  assert.deepEqual(calls,[]);
});

test("short login and a saved PAM login are sent to PVE with exactly one fixed realm", async t => {
  const {http,calls}=harness(t);
  for (const username of ["teacher","teacher@pam"]) {
    const r=await http("login",{body:{username,password:"fixture",realm:"pve"}});
    assert.equal(r.status,200); assert.deepEqual(calls.at(-1),["/access/ticket",{username:good.username,password:"fixture","new-format":"1"}]);
  }
});

test("foreign realms and malformed usernames are refused without forwarding credentials", async t => {
  const {http,calls}=harness(t);
  for (const username of ["teacher@pve","root@ldap","teacher@pam@pam","@pam","teacher@","no user","user!token",""]) {
    const r=await http("login",{body:{username,password:"fixture"}});
    assert.equal(r.status,400,username);
    assert.equal(r.headers["Set-Cookie"],undefined);
  }
  assert.deepEqual(calls,[]);
});

test("mismatched upstream identities cannot create a session at login or after OTP", async t => {
  for (const step of ["login","otp"]) {
    let first=true;
    const {http}=harness(t,{request:async()=>{
      if (step==="otp" && first) { first=false;return {...good,NeedTFA:1,ticket:"PVE:!tfa!challenge"}; }
      return {...good,username:"root@pam",ticket:"PVE:root@pam:fixture"};
    }});
    const login=await http("login",{body:{username:"teacher",password:"fixture"}});
    let result=login;
    if (step==="otp") {
      assert.deepEqual(login.json,{tfa:true});
      const cookie=login.headers["Set-Cookie"].split(";")[0];
      result=await http("otp",{cookie,body:{otp:"123456"}});
      assert.equal((await http("center",{cookie})).status,401);
    }
    assert.ok(result.status>=400,step); assert.equal(result.headers["Set-Cookie"],undefined);
  }
});
test("ticket stays server-side; ACL-checked fixed routes only; serial reservation expires", async t => {
  let time=0, busy=false;
  const {gateway,http,login,enter,calls} = harness(t,{now:()=>time,assessmentBusy:()=>busy});
  const cookie = await login();
  const center=await enter(cookie);
  assert.ok(!cookie.includes("teacher") && !cookie.includes("PVE:"));
  assert.deepEqual((await http("session",{method:"GET",cookie})).json,{user:good.username});
  const open = (id,mode="serial") => http(id+"/open",{cookie,body:{mode,center,node:"other.invalid"}});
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
  assert.equal((await http("logout",{cookie,body:{center}})).status,200);
  assert.equal((await open(103)).status,401);
});
test("TFA challenge is not a session and must be satisfied upstream", async t => {
  const calls=[];
  const {http} = harness(t,{request:async(path,fields) => {
    calls.push(fields);
    return calls.length===1 ? {...good,NeedTFA:1,ticket:"PVE:!tfa!challenge"} : good;
  }});
  const r=await http("login",{body:{username:"teacher",password:"fixture"}});
  assert.deepEqual(r.json,{tfa:true}); const cookie=r.headers["Set-Cookie"].split(";")[0];
  assert.equal((await http("101/open",{cookie,body:{mode:"serial"}})).status,401);
  assert.equal((await http("center",{cookie})).status,401);
  const otp=await http("otp",{cookie,body:{otp:"123456",username:"root@pam"}});
  assert.equal(otp.status,200); assert.deepEqual(calls[1],{username:good.username,password:"totp:123456","tfa-challenge":"PVE:!tfa!challenge"});
  assert.deepEqual((await http("session",{method:"GET",cookie})).json,{user:null});
});
test("VM.Console denial is reported without a ticket or leaked serial lock", async t => {
  const {gateway,login,enter,http}=harness(t,{request:async path=>{
    if (path==="/access/ticket") return good;
    throw Object.assign(new Error("Нет права VM.Console"),{status:403});
  }});
  const cookie=await login();
  assert.equal((await http("102/open",{cookie,body:{mode:"serial",center:await enter(cookie)}})).status,403);
  assert.equal(gateway.routerBusy(),false);
});

class Wire extends EventEmitter {
  data=""; buffers=[]; destroyed=false;
  write(text) {this.data+=text;if(Buffer.isBuffer(text))this.buffers.push(text);}
  end(text) {if(text)this.write(text);this.destroy();}
  destroy() {if(!this.destroyed){this.destroyed=true;this.emit("close");}}
  setTimeout() {} pause() {} resume() {} pipe() {} unpipe() {}
}
test("WSS checks origin, owner and one-time handle; logout ends active connection", async t => {
  let upstream;
  const {gateway,http,login,enter} = harness(t,{openUpgrade:(path,ticket,headers)=>{
    assert.match(path,/^\/nodes\/lab\/qemu\/101\/vncwebsocket\?port=5901&vncticket=/);
    assert.equal(ticket,good.ticket); assert.equal(headers.cookie,undefined);
    upstream = new Wire(); return upstream;
  }});
  const a=await login(), b=await login();
  const center=await enter(a);
  const {wsPath}= (await http("101/open",{cookie:a,body:{mode:"serial",center}})).json;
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
  assert.equal((await http("logout",{cookie:a,body:{center}})).status,200);
  assert.equal(sock.destroyed,true); assert.equal(peer.destroyed,true); assert.equal(gateway.routerBusy(),false);
});

function centerFixture(t,opts={}) {
  const key=Buffer.alloc(16,7).toString("base64");
  const accept=createHash("sha1").update(key+"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  let upstream;
  const {gateway,http,login,enter}=harness(t,{request:async (path,fields,session)=>{
    if(path==="/access/ticket") return {...good,username:fields.username,ticket:"PVE:"+fields.username+":fixture"};
    return {user:session.user,port:5901,ticket:"PVEVNC:temporary"};
  },openUpgrade:()=>{
    upstream=new Wire();
    upstream.end=()=>{}; // ClientRequest.end sends the handshake; it does not close its socket.
    return upstream;
  },...opts});
  const open=(cookie,center,id=101,mode="serial")=>http(id+"/open",{cookie,body:{mode,center}});
  function dial(cookie,wsPath) {
    const client=new Wire();
    gateway.upgrade({socket:{encrypted:true},url:wsPath,method:"GET",headers:{host:"checker.test:8007",origin,cookie,
      upgrade:"websocket","sec-websocket-version":"13","sec-websocket-key":key,"sec-websocket-protocol":"binary"}},client,Buffer.alloc(0));
    return client;
  }
  function handshake(client) {
    const peer=new Wire();
    upstream.emit("upgrade",{statusCode:101,headers:{"sec-websocket-accept":accept,
      "sec-websocket-protocol":"binary"}},peer,Buffer.alloc(0));
    assert.match(client.data,/101 Switching Protocols/);
    return peer;
  }
  async function active(cookie,center,id,mode) {
    const r=await open(cookie,center,id,mode); assert.equal(r.status,200);
    const client=dial(cookie,r.json.wsPath), peer=handshake(client);
    return {client,peer};
  }
  return {login,enter,http,open,dial,active,gateway};
}

for(const sharedCookie of [true,false]) test("entering a new center immediately closes every old serial and VNC handle: "+
  (sharedCookie?"same browser cookie":"same PVE principal, different session"),async t=>{
  const {login,enter,open,dial,active,gateway}=centerFixture(t);
  const a=await login(), b=sharedCookie?a:await login(), previous=await enter(a);
  const serial=await active(a,previous,101), vnc=await active(a,previous,103,"vnc");
  const unused=await open(a,previous,102); assert.equal(unused.status,200);
  const current=await enter(b); assert.notEqual(current,previous);
  for(const {client,peer} of [serial,vnc]) {
    assert.equal(peer.destroyed,true);
    const close=Buffer.concat(client.buffers);
    assert.equal(close[0],0x88); assert.equal(close.readUInt16BE(2),4001);
  }
  assert.equal(gateway.routerBusy(),false);
  assert.match(dial(a,unused.json.wsPath).data,/403/);
  const obsolete=await open(a,previous);
  assert.equal(obsolete.status,409); assert.equal(obsolete.json.code,"CENTER_REPLACED");
  assert.equal((await open(b,current)).status,200);
});

test("authenticated centers are isolated by PAM account; neither another user nor a forged lease can displace an operator",async t=>{
  const {login,enter,http,open,active}=centerFixture(t);
  const a=await login("teacher"), b=await login("operator"), ac=await enter(a);
  const own=await active(a,ac,101);
  assert.equal((await http("center",{cookie:a,headers:{origin:"https://other.invalid"}})).status,403);
  const bc=await enter(b);
  assert.equal((await open(b,bc,101)).status,409);
  assert.equal((await open(b,ac,105)).status,409);
  assert.equal((await open(a,ac,102)).status,200);
  assert.equal(own.client.destroyed,false); assert.equal(own.peer.destroyed,false);
});

test("root@pam center entry retires every managed user's existing center; a similar root name grants no such power",async t=>{
  const {login,enter,active,open,gateway}=centerFixture(t);
  const a=await login(), ac=await enter(a), own=await active(a,ac,101);
  const limited=await login("root-test"), lc=await enter(limited), other=await active(limited,lc,103,"vnc");
  assert.equal(own.peer.destroyed,false);
  const root=await login("root");
  assert.equal(own.peer.destroyed,false); assert.equal(other.peer.destroyed,false); // Login alone is not center entry.
  const rc=await enter(root);
  assert.equal(own.peer.destroyed,true); assert.equal(other.peer.destroyed,true); assert.equal(gateway.routerBusy(),false);
  assert.equal((await open(a,ac)).json.code,"CENTER_REPLACED");
  assert.equal((await open(limited,lc)).json.code,"CENTER_REPLACED");
  assert.equal((await open(root,rc)).status,200);
});

test("a termproxy request finishing after center replacement cannot hand out or unlock the new lease",async t=>{
  let resolveFirst, markStarted;
  const started=new Promise(resolve=>{markStarted=resolve;});
  const {login,enter,open,gateway}=centerFixture(t,{request:async(path)=>{
    if(path==="/access/ticket") return good;
    if(!resolveFirst) {
      const wait=new Promise(resolve=>{resolveFirst=resolve;}); markStarted(); await wait;
    }
    return {user:good.username,port:5901,ticket:"PVEVNC:test"};
  }});
  const cookie=await login(), old=await enter(cookie), pending=open(cookie,old);
  await started;
  const current=await enter(cookie);
  assert.equal((await open(cookie,current)).status,200);
  resolveFirst();
  const obsolete=await pending;
  assert.equal(obsolete.status,409); assert.equal(obsolete.json.code,"CENTER_REPLACED");
  assert.equal(obsolete.json.wsPath,undefined);
  assert.equal(gateway.routerBusy(),true);
  assert.equal((await open(cookie,current)).status,409);
});

test("stale or absent center cannot log out the active tab sharing its session cookie",async t=>{
  const {login,enter,http,open,active}=centerFixture(t);
  const cookie=await login(), old=await enter(cookie), center=await enter(cookie);
  const live=await active(cookie,center,101);
  for(const body of [{center:old},{}]) {
    const r=await http("logout",{cookie,body});
    assert.equal(r.status,409); assert.equal(r.json.code,"CENTER_REPLACED");
    assert.equal(r.headers["Set-Cookie"],undefined);
  }
  assert.deepEqual((await http("session",{cookie,method:"GET"})).json,{user:good.username});
  assert.equal(live.peer.destroyed,false); assert.equal((await open(cookie,center,102)).status,200);
  const done=await http("logout",{cookie,body:{center}});
  assert.equal(done.status,200); assert.match(done.headers["Set-Cookie"],/Max-Age=0/);
  assert.equal(live.peer.destroyed,true);
});

test("logout stays available without a center for an unclaimed login or a pending OTP prompt",async t=>{
  for(const challenge of [false,true]) {
    const {http,login}=harness(t,{request:async()=>challenge?{...good,NeedTFA:1,ticket:"PVE:!tfa!challenge"}:good});
    const cookie=await login(), done=await http("logout",{cookie});
    assert.equal(done.status,200); assert.match(done.headers["Set-Cookie"],/Max-Age=0/);
    assert.deepEqual((await http("session",{cookie,method:"GET"})).json,{user:null});
  }
});

function runRequest(cookie, headers={}) {
  return {headers:{host:"checker.test:8007",origin,cookie,...headers},socket:{encrypted:true}};
}

test("assessment drops all managed serial and VNC connections and reservations, without logging out their owners",async t=>{
  let busy=false;
  const {login,enter,http,open,dial,active,gateway}=centerFixture(t,{assessmentBusy:()=>busy});
  const a=await login(), ac=await enter(a), b=await login("operator"), bc=await enter(b), root=await login("root");
  const serial=await active(a,ac,100,"serial"), vnc=await active(b,bc,106,"vnc");
  const unused=await open(b,bc,102);
  const upgrading=dial(a,(await open(a,ac,103,"vnc")).json.wsPath);
  assert.equal(gateway.prepareAssessment(runRequest(root)),4);
  busy=true;
  for (const {client,peer} of [serial,vnc]) {
    assert.ok(peer.destroyed);
    assert.deepEqual(Buffer.concat(client.buffers),Buffer.from([0x88,2,0x0f,0xa2]));
  }
  assert.ok(upgrading.destroyed);
  assert.match(dial(b,unused.json.wsPath).data,/403/);
  const freshCenter=await enter(b); // The page can be opened now; only VM connections are gated.
  for (const [id,mode] of [[100,"serial"],[102,"serial"],[103,"vnc"]]) {
    const r=await open(b,freshCenter,id,mode);
    assert.equal(r.status,409); assert.equal(r.json.code,"ASSESSMENT_RUNNING");
  }
  busy=false;
  assert.equal((await http("session",{cookie:a,method:"GET"})).json.user,good.username);
  assert.equal((await open(a,ac,100)).status,200);
  assert.equal((await open(b,freshCenter,103,"vnc")).status,200);
});

test("the assessment route cannot be used to disconnect other users' consoles without their authority",async t=>{
  const {login,enter,active,gateway}=centerFixture(t);
  const a=await login(), anotherSession=await login(), ac=await enter(a), b=await login("operator"), bc=await enter(b);
  assert.equal(gateway.prepareAssessment(runRequest(undefined,{origin:undefined})),0);
  assert.throws(()=>gateway.prepareAssessment(runRequest(undefined,{origin:"https://other.invalid"})),{status:403});
  const av=await active(a,ac,103,"vnc");
  assert.throws(()=>gateway.prepareAssessment(runRequest()),{status:401});
  assert.throws(()=>gateway.prepareAssessment(runRequest(a,{origin:undefined})),{status:403});
  assert.throws(()=>gateway.prepareAssessment(runRequest(a,{"sec-fetch-site":"cross-site"})),{status:403});
  assert.throws(()=>gateway.prepareAssessment(runRequest(b)),{status:403});
  assert.equal(av.peer.destroyed,false);
  assert.equal(gateway.prepareAssessment(runRequest(anotherSession)),1);
  const a2=await active(a,ac,101,"serial"), bv=await active(b,bc,104,"serial");
  assert.throws(()=>gateway.prepareAssessment(runRequest(a)),{status:403});
  assert.equal(a2.peer.destroyed,false); assert.equal(bv.peer.destroyed,false);
});

test("a delayed ticket arriving even after an entire assessment cannot become usable or remove its successor",async t=>{
  let started, complete;
  const pendingRequest=new Promise(resolve=>{started=resolve;});
  const {login,enter,open,gateway}=centerFixture(t,{request:async path=>{
    if (path==="/access/ticket") return good;
    if (!complete) { const issued=new Promise(resolve=>{complete=resolve;}); started(); await issued; }
    return {user:good.username,port:5901,ticket:"PVEVNC:temporary"};
  }});
  const a=await login(), ac=await enter(a), slow=open(a,ac,101);
  await pendingRequest;
  assert.equal(gateway.prepareAssessment(runRequest(a)),1);
  assert.equal((await open(a,ac,101)).status,200); // The run has already ended.
  complete();
  const r=await slow;
  assert.equal(r.status,409); assert.equal(r.json.code,"ASSESSMENT_RUNNING"); assert.equal(r.json.wsPath,undefined);
  assert.equal((await open(a,ac,101)).status,409);
});
