import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {consoleUrl, inputFrame, serialReceiver, sizeFrame} from "../public/console-wire.js";

test("termproxy sends byte-sized UTF-8 data and geometry", () => {
  assert.equal(inputFrame("Рус🙂"), "0:10:Рус🙂");
  assert.equal(sizeFrame(132, 43), "1:132:43:");
});
test("fragmented OK handshake does not lose the following guest bytes", () => {
  const calls = [];
  const receive = serialReceiver(() => calls.push("OK"), bytes => calls.push(...bytes));
  receive(Uint8Array.of(79));
  receive(Uint8Array.of(75, 0xD0, 0x90));
  receive(Uint8Array.of(10));
  assert.deepEqual(calls, ["OK", 0xD0, 0x90, 10]);
  assert.throws(() => serialReceiver(()=>{},()=>{})(Uint8Array.of(69)), /билет/);
});
test("VM tickets only go to a same-origin TLS websocket", () => {
  const base = "https://example.test:8007";
  assert.equal(consoleUrl(base, "/api/console/socket/aB_123-45"), "wss://example.test:8007/api/console/socket/aB_123-45");
  for (const bad of ["//another.test/a","https://another.test/a","/api/console/socket/../admin","/api/console/socket/foo?pwd=x"])
    assert.throws(() => consoleUrl(base,bad));
  assert.throws(() => consoleUrl("http://example.test:8007", "/api/console/socket/abc"));
});
test("console view requires interactive login and never persists credentials", async () => {
  const html = await readFile(new URL("../public/consoles.html",import.meta.url), "utf8");
  const js = await readFile(new URL("../public/consoles.js",import.meta.url), "utf8");
  assert.match(html, /href="\/"/); assert.match(html, /type="password"/); assert.match(html,/one-time-code/);
  assert.match(html, /id="workbench" hidden/);
  assert.doesNotMatch(js, /localStorage|sessionStorage|document\.cookie|new EventSource|root@pam|8443|:8006/);
});
