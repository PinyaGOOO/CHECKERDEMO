import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { extname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { pendingAssessment } from "./data/assessment.js";
import { applyLiveInfrastructure, getInfrastructure, resetInfrastructureCache } from "./services/infrastructure.js";
import { trafficCapture } from "./services/traffic-capture.js";
import { createPveConsoleGateway } from "./services/pve-console-gateway.js";
import { createWebListener } from "./services/web-listener.js";
import { lastAssessmentStore } from "./services/last-assessment.js";

const publicAssets = new Set([
  "index.html", "app.js", "styles.css", "favicon.svg",
  "criteria.html", "criteria.js", "criteria.css",
  "simulation.html", "simulation.js", "simulation.css",
  "consoles.html", "consoles.js", "consoles.css", "console-wire.js"
]);
const root = fileURLToPath(new URL("../public/", import.meta.url));
const modulesRoot = fileURLToPath(new URL("../node_modules/", import.meta.url));
const xtermAssets = new Map([
  ["/vendor/xterm/xterm.css", "@xterm/xterm/css/xterm.css"],
  ["/vendor/xterm/xterm.mjs", "@xterm/xterm/lib/xterm.mjs"],
  ["/vendor/xterm/addon-fit.mjs", "@xterm/addon-fit/lib/addon-fit.mjs"]
]);
const port = Number(process.env.PORT || 8007);

const types = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8"
};

function json(response, status, body, headers = {}) {
  response.writeHead(status, { "Content-Type": types[".json"], "Cache-Control": "no-store", ...headers });
  response.end(JSON.stringify(body));
}

function sendEvent(response, payload) {
  response.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function publishRunEvent(run, payload) {
  const event = { sequence: run.events.length + 1, at: new Date().toISOString(), ...payload };
  run.events.push(event);
  for (const client of run.clients) sendEvent(client, event);
  return event;
}

function beginRun(runs, execute, invalidate, disconnected) {
  const run = {
    id: `run-${randomUUID()}`,
    status: "running",
    startedAt: new Date().toISOString(),
    completed: 0,
    total: null, // Only executed checks count; SSH and local runs differ.
    events: [],
    clients: new Set(),
    assessment: null
  };
  runs.history.set(run.id, run);
  runs.active = run; // Deduplicate simultaneous POST requests before yielding.
  queueMicrotask(async () => {
    try {
      // The gateway already closed its sockets; give PVE's termproxy time to
      // detach from serial0 before the checker attempts its first guest read.
      if (disconnected > 0) await delay(200);
      invalidate();
      const base = pendingAssessment();
      base.lab.startedAt = run.startedAt;
      const assessment = await execute(base, {
        report(entry) {
          if (entry.kind === "result") run.completed++;
          publishRunEvent(run, { type: entry.kind, completed: run.completed, total: run.total, ...entry });
        }
      });
      assessment.lab.checkedAt = new Date().toISOString();
      runs.latest = assessment;
      runs.store?.save(assessment);
      run.assessment = assessment;
      run.total = run.completed;
      run.status = "completed";
      run.completedAt = new Date().toISOString();
      publishRunEvent(run, { type: "complete", completed: run.total, total: run.total, assessment });
    } catch (error) {
      run.status = "failed";
      run.completedAt = new Date().toISOString();
      run.error = error.message;
      publishRunEvent(run, { type: "error", completed: run.completed, total: run.total, message: error.message });
    } finally {
      runs.active = null;
      for (const client of run.clients) client.end();
      run.clients.clear();
    }
  });

  while (runs.history.size > 20) runs.history.delete(runs.history.keys().next().value);
  return run;
}

function runProgress(run) {
  const { id, status, startedAt, completed, total } = run;
  return { id, status, startedAt, completed, total };
}

async function serveStatic(pathname, response) {
  const requested = pathname === "/" ? "index.html" : pathname.slice(1);
  let resolved;
  if (publicAssets.has(requested)) resolved = join(root, requested);
  else if (xtermAssets.has(pathname)) resolved = join(modulesRoot, xtermAssets.get(pathname));
  else if (/^\/vendor\/novnc\/(?:core|vendor)\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.js$/.test(pathname)) {
    resolved = join(modulesRoot, "@novnc/novnc", pathname.slice("/vendor/novnc/".length));
  } else return false;
  try {
    const content = await readFile(resolved);
    response.writeHead(200, {
      "Content-Type": types[extname(resolved)] || "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "SAMEORIGIN",
      "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
      "Cache-Control": "no-cache"
    });
    response.end(content);
    return true;
  } catch {
    return false;
  }
}

export function createRequestHandler({ execute = applyLiveInfrastructure, invalidate = resetInfrastructureCache, makeGateway = createPveConsoleGateway, store = null } = {}) {
  const runs = { active: null, latest: store?.read() ?? null, store, history: new Map() };
  const gateway = makeGateway({ assessmentBusy: () => Boolean(runs.active) });
  const handler = async (request, response) => {
    try { return await handleRequest(request, response, runs, execute, invalidate, gateway); }
    catch {
      if (!response.headersSent) return json(response, 500, { error: "Не удалось выполнить запрос" });
      response.destroy();
    }
  };
  handler.upgrade = (req, socket, head) => {
    Promise.resolve().then(() => gateway.upgrade(req, socket, head)).catch(() => socket.destroy());
  };
  return handler;
}

async function handleRequest(request, response, runs, execute, invalidate, gateway) {
  const url = new URL(request.url, "http://localhost");
  if (url.pathname.startsWith("/api/console/")) {
    if (!request.socket.encrypted) return json(response, 403, { error: "Требуется HTTPS" });
    if (await gateway.handle(request, response)) return;
    return json(response, 404, { error: "Not found" });
  }

  if (request.method === "GET" && url.pathname === "/api/health") {
    return json(response, 200, { ok: true, mode: process.env.CHECKER_MODE || "mock", time: new Date().toISOString() });
  }

  if (request.method === "GET" && url.pathname === "/api/assessment") {
    return json(response, 200, { ...(runs.latest || pendingAssessment()), activeRun: runs.active && runProgress(runs.active) });
  }

  if (request.method === "GET" && url.pathname === "/api/official") {
    if (!runs.latest?.official) return json(response, 404, { error: "Сначала запустите проверку" });
    return json(response, 200, runs.latest.official);
  }

  if (request.method === "GET" && url.pathname === "/api/infrastructure") {
    try {
      const fresh = url.searchParams.get("fresh") === "1";
      return json(response, 200, await getInfrastructure({ fresh }));
    } catch (error) {
      return json(response, 502, { error: "Proxmox inventory unavailable", message: error.message });
    }
  }

  if (request.method === "GET" && url.pathname === "/api/traffic/events") {
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive"
    });
    response.write(": connected\n\n");
    await trafficCapture.addClient(response);
    request.on("close", () => trafficCapture.removeClient(response));
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/runs") {
    if (request.headers["sec-fetch-site"] === "cross-site" ||
        (request.headers.origin !== undefined && request.headers.origin !== "https://" + request.headers.host)) {
      return json(response, 403, { error: "Запустите проверку со страницы Checker" });
    }
    if (runs.active) return json(response, 202, runProgress(runs.active));
    let disconnected;
    try { disconnected = gateway.prepareAssessment(request); }
    catch (error) {
      if (error.status !== 401 && error.status !== 403) throw error;
      return json(response, error.status, { error: error.message });
    }
    // Keep teardown and the reservation synchronous: no new ticket can be
    // issued and no second run started between them.
    return json(response, 202, runProgress(beginRun(runs, execute, invalidate, disconnected)));
  }

  const runMatch = url.pathname.match(/^\/api\/runs\/([^/]+)(\/events)?$/);
  if (request.method === "GET" && runMatch) {
    const run = runs.history.get(runMatch[1]);
    if (!run) return json(response, 404, { error: "Run not found" });
    if (runMatch[2] === "/events") {
      response.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive"
      });
      response.write(": connected\n\n");
      run.events.forEach((event) => sendEvent(response, event));
      if (run.status === "running") {
        run.clients.add(response);
        request.on("close", () => run.clients.delete(response));
      } else {
        response.end();
      }
      return;
    }
    return json(response, 200, {
      id: run.id, status: run.status, startedAt: run.startedAt, completedAt: run.completedAt,
      completed: run.completed, total: run.total, error: run.error, assessment: run.assessment
    });
  }

  if (request.method === "GET" && await serveStatic(url.pathname, response)) return;
  json(response, 404, { error: "Not found" });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const key = await readFile(process.env.CHECKER_TLS_KEY || "/etc/web-demo-checker/site-tls/server.key");
  const cert = await readFile(process.env.CHECKER_TLS_CERT || "/etc/web-demo-checker/site-tls/server.crt");
  const handler = createRequestHandler({store:lastAssessmentStore(pendingAssessment().lab.id)});
  createWebListener({ key, cert, handler, upgrade: handler.upgrade }).listen(port, "0.0.0.0", () => {
    console.log(`Web Demo Checker: https://localhost:${port}`);
    console.log(`Transport: ${process.env.CHECKER_TRANSPORT || "ssh"}`);
  });
}
