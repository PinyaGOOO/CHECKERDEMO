import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const script = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");

test("dashboard links stay on the same origin; removed controls are absent", () => {
  for (const page of ["consoles", "criteria", "simulation"])
    assert.ok(html.includes('href="/' + page + '.html"'));
  assert.doesNotMatch(html, /connection-label|connection-dot|device-role|data-mode|online-count|class="legend"|title="Обновить"|aria-label="Настройки"|ДЕМОЭКЗАМЕН ·/);
});

for (const pending of [true, false]) test("renders the simplified dashboard: " + (pending ? "pending" : "completed"), async () => {
  function element() {
    return {dataset: {}, style: {setProperty() {}}, classList: {toggle() {}}, children: [],
      append(child) { this.children.push(child); }, querySelector: element,
      setAttribute() {}, addEventListener() {}};
  }
  const elements = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(([,id]) => ["#" + id, element()]));
  const assessment = {
    lab: {title: "Демоэкзамен", mode: pending ? "pending" : "live"},
    devices: [{id:"hq-rtr", vmid:101, name:"HQ-RTR", state:"running", checks: [
      {title:"Hostname", method:"serial", status: pending ? "unknown" : "pass", source: pending ? "pending" : "live"}
    ]}],
    official: pending ? null : {score: 1, maxScore: 2, evaluatedCount: 1, criteria:[{status:"pass"}, {status:"unknown"}]}
  };
  runInNewContext(script, {
    document: {querySelector: selector => elements.get(selector) ?? null, createElement: element},
    fetch: async () => ({ok:true, json:async () => assessment})
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements.get("#lab-title").textContent, "Демоэкзамен");
  assert.equal(elements.get("#score-caption").textContent,
    pending ? "Запустите проверку, чтобы получить результат" : "Оценено критериев: 1 из 2");
  const [check] = elements.get("#check-list").children;
  assert.match(check.innerHTML, /Hostname/);
  assert.doesNotMatch(check.innerHTML, /\bLIVE\b|live-badge/);
});
