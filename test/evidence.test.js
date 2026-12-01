import test from "node:test";
import assert from "node:assert/strict";
import { ProxmoxSshAdapter } from "../src/adapters/proxmox-ssh.js";
import { applyOfficialAssessment } from "../src/checks/official-assessment.js";

test("QGA transport requires a complete exit status, not just a PID", async () => {
  const adapter = new ProxmoxSshAdapter();
  for (const result of [{pid: 12}, {exited: 0}, {exited: 1, signal: 9}, {exited: 1}]) {
    adapter.execute = async () => JSON.stringify(result);
    await assert.rejects(adapter.guestExec(104, "/bin/true"), /не подтвердил/);
  }
  // An actual negative probe (e.g. ping) is not a transport failure.
  adapter.execute = async () => '{"exited":1,"exitcode":1}';
  assert.equal((await adapter.guestExec(104, "/bin/false")).exitcode, 1);
});

test("only guest-ping can succeed without returning data", async () => {
  const adapter = new ProxmoxSshAdapter();
  adapter.execute = async () => "";
  assert.deepEqual(await adapter.guestCommand(104, "ping"), {ok: true});
  await assert.rejects(adapter.guestCommand(104, "get-host-name"), /не вернул/);
});

test("inaccessible DHCP or tunnel does not earn points for a partial configuration", () => {
  const checks = ["hq-dhcp-server", "hq-tunnel", "br-tunnel"].map(id =>
    ({id, status: "unknown", evidence: "Serial CLI недоступен"}));
  const {official} = applyOfficialAssessment({devices: [{checks}]});
  for (const code of ["1.5","1.6"]) {
    assert.equal(official.criteria.find(c => c.code === code).level, null);
  }
});
