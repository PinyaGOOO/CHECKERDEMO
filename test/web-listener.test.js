import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, unlink, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import { createWebListener } from "../src/services/web-listener.js";

test("one TCP port: HTTP navigations redirect to the same TLS port, plaintext writes never reach the app", async t => {
  const dir = await mkdtemp(join(tmpdir(), "checker-tls-test-"));
  const keyFile = join(dir, "server.key"), certFile = join(dir, "server.crt");
  t.after(async () => { for (const f of [keyFile,certFile]) if (existsSync(f)) await unlink(f); await rmdir(dir); });
  const gitSsl = "C:/Program Files/Git/usr/bin/openssl.exe";
  execFileSync(process.platform === "win32" && existsSync(gitSsl) ? gitSsl : "openssl",
    ["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-subj","/CN=localhost","-addext","subjectAltName=IP:127.0.0.1,DNS:localhost",
     "-keyout",keyFile,"-out",certFile], {stdio:"pipe"});
  const cert = await readFile(certFile), key = await readFile(keyFile);
  let hits = 0;
  const server = createWebListener({ cert,key, handler(req,res) { hits++; res.setHeader("Connection","close"); res.end("secure"); }, upgrade(_req,socket) { socket.destroy(); } });
  server.listen(0,"127.0.0.1"); await once(server,"listening");
  t.after(() => server.close());
  const {port} = server.address();
  function call(client, method="GET", headers={}) {
    return new Promise((resolve,reject) => {
      const req=client.request({hostname:"127.0.0.1",port,path:"/consoles.html?view=1",method,headers,ca:cert,agent:false},res=>{
        res.resume(); res.on("end",()=>resolve(res));
      });
      req.setTimeout(3000,()=>req.destroy(new Error("listener timeout"))); req.on("error",reject); req.end();
    });
  }
  const plain = await call(http);
  assert.equal(plain.statusCode,308);
  assert.equal(plain.headers.location,`https://127.0.0.1:${port}/consoles.html?view=1`);
  assert.equal((await call(http,"GET",{host:"unrelated.invalid"})).statusCode,400);
  assert.equal((await call(http,"POST")).statusCode,400);
  assert.equal(hits,0);
  assert.equal((await call(https)).statusCode,200); assert.equal(hits,1);
});
