import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";

const css = await readFile(new URL("../public/consoles.css", import.meta.url), "utf8");
const html = await readFile(new URL("../public/consoles.html", import.meta.url), "utf8");

test("the console topology keeps ISP above aligned HQ and BR columns, and entire branches together on mobile", () => {
  const matrices = [...css.matchAll(/grid-template-areas\s*:\s*([^;]+);/g)].map(([,value]) =>
    [...value.matchAll(/"([^"]+)"/g)].map(([,row]) => row.trim().split(/\s+/)));
  assert.deepEqual(matrices, [
    [["isp","isp"],["hq-head","br-head"],["hq-rtr","br-rtr"],["hq-srv","br-fw"],["hq-cli","br-srv"]],
    [["isp"],["hq-head"],["hq-rtr"],["hq-srv"],["hq-cli"],["br-head"],["br-rtr"],["br-fw"],["br-srv"]]
  ]);
  const slots = [...css.matchAll(/\.device\[data-vmid="(\d+)"\]\s*\{\s*grid-area:\s*([\w-]+)\s*;/g)];
  assert.deepEqual(Object.fromEntries(slots.map(([,id,area]) => [id,area])), {
    100:"isp",101:"hq-rtr",104:"hq-srv",106:"hq-cli",102:"br-rtr",103:"br-fw",105:"br-srv"
  });
  assert.match(css, /width:\s*min\(820px,\s*100%\);\s*justify-self:\s*center/);
  assert.match(css, /@media\s*\(max-width:\s*900px\)\s*\{\s*#devices\s*\{[^}]*"isp"\s*"hq-head"/);
  assert.match(html, /class="branch-heading hq-heading"/);
  assert.match(html, /class="branch-heading br-heading"/);
});

test("disconnected terminals keep their space across breakpoints and fullscreen fills the card", () => {
  const heights = [...css.matchAll(/\.device \.viewer\s*\{\s*height:\s*(\d+)px/g)].map(([,height]) => Number(height));
  assert.deepEqual(heights,[310,290,250]);
  assert.match(css, /\.device:fullscreen \.viewer\s*\{[^}]*flex:\s*1;[^}]*height:\s*auto/);
  assert.match(html, /id="workbench" hidden[\s\S]*id="connect-all"[\s\S]*id="disconnect-all"[\s\S]*id="devices"/);
});
