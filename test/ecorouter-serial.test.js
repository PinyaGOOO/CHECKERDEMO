import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { EcoRouterSerialAdapter, parseEcoRouterHostname } from "../src/adapters/ecorouter-serial.js";
import { applyUserChecks } from "../src/checks/users.js";

const credentials = { username: "fixture-user", password: "fixture-value" };

test("EcoRouter factory config without hostname still has an effective hostname", () => {
  assert.equal(parseEcoRouterHostname("show running-config\n!\nend\n(END)ecorouter>"), "ecorouter");
  assert.equal(parseEcoRouterHostname("show running-config\n!\nend"), null);
});

function fixture(initial, response, timeout = 400) {
  const writes = [];
  const connect = () => {
    const socket = new EventEmitter();
    socket.setEncoding = () => {};
    socket.destroy = () => socket.emit("close");
    const data = (text, ms = 0) => setTimeout(() => socket.emit("data", text), ms);
    socket.write = value => { writes.push(value); response(value, data, socket); };
    queueMicrotask(() => { socket.emit("connect"); if (initial) data(initial); });
    return socket;
  };
  return { writes, adapter: new EcoRouterSerialAdapter({ connect, timeout }) };
}

test("EcoRouter: each prompt is consumed once and own completed show session logs out", async () => {
  const { adapter, writes } = fixture("ecorouter login: ", (value, data) => {
    if (value === "fixture-user\r") data("Password: ", 90);
    if (value === "fixture-value\r") data("\r\nbr-rtr>", 90);
    if (value === "show hostname\r") { data("show hostname\r\nBR"); data("-RTR\r\nbr-rtr>", 100); }
    if (value === "exit\r") data("\r\necorouter login: ");
  });
  assert.match(await adapter.runCommand(102, credentials, "show hostname"), /BR-RTR/);
  assert.deepEqual(writes, ["fixture-user\r","fixture-value\r","show hostname\r","exit\r"]);
});

test("EcoRouter: erased --More-- and (END) share a line with the real CLI prompt on serial0", async () => {
  const {adapter, writes} = fixture("ecorouter login: ", (value, data) => {
    if (value === "fixture-user\r") data("Password: ");
    if (value === "fixture-value\r") data("\r\necorouter>");
    if (value === "show running-config\r") data("show running-config\r\n!\r\nend\x1b[m\r\n\x1b[m\r\n--More--");
    if (value === " ") {
      data("\r\x1b[K\x1b[7m(END)\x1b[27m\x1b[K");
      data("\r\x1b[K\r\x1b[Kecorouter>", 100);
    }
    if (value === "exit\r") data("ecorouter login: ");
  });
  assert.equal(await adapter.getHostname(101, credentials), "ecorouter");
  assert.deepEqual(writes, ["fixture-user\r","fixture-value\r","show running-config\r"," ","exit\r"]);
});

test("EcoRouter: pre-existing console or unanswered login cannot count as a bad password", async () => {
  for (const prompt of ["hq-rtr(config)#", "Password: "]) {
    const {adapter, writes} = fixture(prompt, () => {});
    await assert.rejects(adapter.testCredentials(101, credentials), /занята/);
    assert.deepEqual(writes, []);
  }
  const {adapter, writes} = fixture("ecorouter login: ", () => {}, 140);
  await assert.rejects(adapter.testCredentials(101, credentials), /не показал приглашение пароля/);
  assert.deepEqual(writes, ["fixture-user\r"]);
});

test("EcoRouter: an explicit rejection is distinct from transport loss", async () => {
  const {adapter, writes} = fixture("ecorouter login:", (value, data) => {
    if (value === "fixture-user\r") data("Password:");
    if (value === "fixture-value\r") data("\r\nLogin incorrect\r\necorouter login:");
  });
  assert.equal(await adapter.testCredentials(102, credentials), false);
  assert.deepEqual(writes, ["fixture-user\r", "fixture-value\r"]);
});

test("EcoRouter: truncated config is not parsed or repeatedly collected in a snapshot", async () => {
  const {adapter, writes} = fixture("ecorouter login:", (value, data, socket) => {
    if (value === "fixture-user\r") data("Password:");
    if (value === "fixture-value\r") data("\r\nhq-rtr#");
    if (value === "show running-config\r") {
      data("hostname hq-rtr\r\ninterface gi0"); setTimeout(() => socket.emit("close"), 60);
    }
  });
  await assert.rejects(adapter.getRunningConfig(101, credentials), /закрыто/);
  await assert.rejects(adapter.getRunningConfig(101, credentials), /закрыто/);
  assert.equal(writes.filter(x => x === "fixture-value\r").length, 1);
});

test("EcoRouter: unrecognized user database is unknown; proven absence is a fail without login", async () => {
  for (const [db, status] of [["incomplete format\nr>", "unknown"], ["User: admin\n Roles:\n  admin ''\nr>", "fail"]]) {
    const assessment = { devices: [101,102,104,105].map(vmid => ({vmid,id:"vm-"+vmid,name:"fixture",checks:[]})) };
    const serial = {getRunningConfig: async () => "hostname r\nr>", getUsersLocalDb: async () => db,
      testCredentials: () => { throw Error("should not attempt login"); }};
    await applyUserChecks(assessment, {vmConsoleCredentials: async () => credentials}, serial);
    assert.equal(assessment.devices[0].checks.find(c => c.id === "hq-net-admin")?.status, status);
  }
});
