// Keep the last finished result across a service update, not across a node boot.
// The lab's /run directory is owned by root; console credentials are never stored here.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export function lastAssessmentStore(labId, dir = "/run/web-demo-checker") {
  const file = join(dir, "last-assessment.json");
  function valid(a) {
    return a?.lab?.id === labId && a.lab.mode === "live" && a.lab.connection?.ok === true &&
      Number.isFinite(Date.parse(a.lab.checkedAt)) && Array.isArray(a.devices) && Array.isArray(a.official?.criteria);
  }
  return {
    read() {
      try { const a = JSON.parse(readFileSync(file, "utf8")); return valid(a) ? a : null; }
      catch { return null; }
    },
    save(a) {
      if (!valid(a)) return;
      try {
        mkdirSync(dir, {recursive:true, mode:0o700});
        const tmp = join(dir, `.result-${randomUUID()}`);
        writeFileSync(tmp, JSON.stringify(a), {mode:0o600, flag:"wx"});
        renameSync(tmp, file);
      } catch { console.warn("Could not cache completed assessment in /run"); }
    }
  };
}
