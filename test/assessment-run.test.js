import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createRequestHandler } from "../src/server.js";

// Exercise the real request handler with injected transports, never a VM or listener.
function harness(execute, extra = {}) {
  const counts = { invalidated: 0, executions: 0 };
  const handle = createRequestHandler({
    invalidate: () => counts.invalidated++,
    execute(...args) { counts.executions++; return execute(...args); }, ...extra
  });
  async function api(method, url, headers = {}) {
    const req = Object.assign(Readable.from([]), { socket: {encrypted:true}, method, url,
      headers: {host:"checker.test:8007", ...headers} });
    const res = {
      text: "", writeHead(status) { this.status = status; },
      write(data) { this.text += data; }, end(data = "") { this.text += data; }
    };
    await handle(req, res);
    return { status: res.status, body: res.text.startsWith("{") ? JSON.parse(res.text) : res.text };
  }
  return { api, counts };
}

function deferred() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}

test("GET is passive and exposes neither sample marks nor sample evidence before the first run", async () => {
  const { api, counts } = harness(() => assert.fail("unexpected run"));
  for (let i = 0; i < 2; i++) {
    const { status, body } = await api("GET", "/api/assessment");
    assert.equal(status, 200);
    assert.equal(body.lab.mode, "pending");
    assert.equal(body.lab.checkedAt, null);
    assert.equal(body.activeRun, null);
    for (const device of body.devices) {
      assert.equal(device.state, "unknown");
      assert.equal(device.score, null);
      for (const check of device.checks) {
        assert.deepEqual([check.status, check.source, check.score, check.duration], ["unknown", "pending", null, null]);
        assert.equal(check.evidence, "Проверка ещё не запускалась");
      }
    }
  }
  assert.equal((await api("GET", "/api/official")).status, 404);
  assert.deepEqual(counts, { invalidated: 0, executions: 0 });
});

test("concurrent starts attach to one run and readers see actual result count", async () => {
  const gate = deferred();
  const { api, counts } = harness(async (base, { report }) => {
    assert.equal(base.lab.mode, "pending");
    report({ kind: "command", message: "collect" });
    report({ kind: "result", message: "observed" });
    await gate.promise;
    report({ kind: "result", message: "unavailable" });
    base.lab.mode = "live";
    return base;
  });
  const launches = await Promise.all(Array.from({ length: 10 }, () => api("POST", "/api/runs")));
  const id = launches[0].body.id;
  assert.ok(launches.every((r) => r.status === 202 && r.body.id === id));
  assert.deepEqual(counts, { invalidated: 1, executions: 1 });
  const during = (await api("GET", "/api/assessment")).body;
  assert.equal(during.activeRun.id, id);
  assert.deepEqual([during.activeRun.completed, during.activeRun.total], [1, null]);
  gate.release();
  await new Promise(setImmediate);
  const final = (await api("GET", `/api/runs/${id}`)).body;
  assert.deepEqual([final.status, final.completed, final.total], ["completed", 2, 2]);
  const events = (await api("GET", `/api/runs/${id}/events`)).body.split("\n").filter((s) => s.startsWith("data: ")).map((s) => JSON.parse(s.slice(6)));
  assert.deepEqual(events.map((e) => [e.type, e.completed, e.total]), [["command", 0, null], ["result", 1, null], ["result", 2, null], ["complete", 2, 2]]);
  const latest = (await api("GET", "/api/assessment")).body;
  assert.equal(latest.lab.checkedAt, final.assessment.lab.checkedAt);
  assert.equal(latest.activeRun, null);
});

test("a failed run keeps the previous completed assessment", async () => {
  let fail = false;
  const { api } = harness(async (base) => {
    if (fail) throw new Error("inventory unavailable");
    base.lab.mode = "live";
    return base;
  });
  await api("POST", "/api/runs");
  await new Promise(setImmediate);
  const previous = (await api("GET", "/api/assessment")).body;
  fail = true;
  const { body: { id } } = await api("POST", "/api/runs");
  await new Promise(setImmediate);
  const failed = (await api("GET", `/api/runs/${id}`)).body;
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /inventory unavailable/);
  assert.deepEqual((await api("GET", "/api/assessment")).body, previous);
});

test("checker serves the same-origin consoles and only their required assets", async () => {
  const { api, counts } = harness(() => assert.fail("unexpected run"));
  for (const [method, path] of [
    ["GET", "/vendor/novnc/package.json"], ["GET", "/vendor/something.js"], ["GET", "/src/server.js"]
  ]) assert.equal((await api(method, path)).status, 404, path);
  for (const path of ["/", "/criteria.html", "/simulation.html", "/consoles.html", "/console-wire.js",
    "/consoles.js", "/consoles.css", "/vendor/xterm/xterm.mjs", "/vendor/novnc/core/rfb.js"]) {
    const page = await api("GET", path);
    assert.equal(page.status, 200);
    assert.doesNotMatch(page.body, /:8443/);
  }
  assert.equal((await api("GET", "/api/health")).body.ok, true);
  assert.deepEqual(counts, { invalidated: 0, executions: 0 });
});

for (const fails of [false, true]) test("a new assessment disconnects consoles once before executing and releases them on "+
  (fails ? "failure" : "success"), {timeout:3000}, async () => {
  const started=deferred(), finish=deferred(), order=[];
  let busy;
  const {api, counts} = harness(async base => {
    order.push("execute"); started.release();
    await finish.promise;
    if (fails) throw Error("fixture");
    return base;
  }, {makeGateway:({assessmentBusy}) => {
    busy=assessmentBusy;
    return {prepareAssessment(req) {
      assert.equal(req.method,"POST"); assert.equal(req.url,"/api/runs");
      order.push("disconnect"); return 7;
    }};
  }});
  const launch = () => api("POST","/api/runs",{origin:"https://checker.test:8007"});
  const all=await Promise.all([launch(),launch(),launch()]);
  assert.ok(all.every(r=>r.status===202 && r.body.id===all[0].body.id));
  assert.deepEqual(order,["disconnect"]); // Already reserved even while termproxy is settling.
  assert.equal(busy(),true);
  await started.promise;
  assert.deepEqual(order,["disconnect","execute"]);
  const joining=await launch();
  assert.equal(joining.body.id,all[0].body.id);
  finish.release();
  await new Promise(setImmediate);
  assert.equal(busy(),false);
  assert.equal((await api("GET","/api/runs/"+joining.body.id)).body.status, fails?"failed":"completed");
  assert.deepEqual(counts,{invalidated:1,executions:1});
  assert.deepEqual(order,["disconnect","execute"]);
});

test("refused console takeover does not reserve a run, execute checks, or invalidate the assessment", async () => {
  for (const status of [401,403]) {
    const {api, counts} = harness(() => assert.fail("unauthorized run"), {
      makeGateway:() => ({prepareAssessment() { throw Object.assign(Error("takeover denied"),{status}); }})
    });
    const before=(await api("GET","/api/assessment")).body;
    const denied=await api("POST","/api/runs",{origin:"https://checker.test:8007"});
    assert.equal(denied.status,status); assert.equal(denied.body.error,"takeover denied");
    assert.deepEqual((await api("GET","/api/assessment")).body,before);
    assert.deepEqual(counts,{invalidated:0,executions:0});
  }
});

test("foreign Origin and cross-site Fetch Metadata are rejected before console teardown", async () => {
  let prepared=0;
  const {api, counts}=harness(() => assert.fail("cross-site run"), {
    makeGateway:() => ({prepareAssessment() { prepared++; return 0; }})
  });
  for (const headers of [{origin:"https://elsewhere.test"},{"sec-fetch-site":"cross-site"}]) {
    assert.equal((await api("POST","/api/runs",headers)).status,403);
  }
  assert.equal(prepared,0);
  assert.deepEqual(counts,{invalidated:0,executions:0});
});
