import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir, networkInterfaces } from "node:os";
import { join } from "node:path";
import { X509Certificate } from "node:crypto";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../deploy/ensure-web-tls.sh", import.meta.url));
const ipv4 = Object.values(networkInterfaces()).flat().find(i => !i.internal && i.family === "IPv4")?.address;
const supported = process.platform === "linux" && process.getuid() === 0 && ipv4 &&
  ["openssl","ip","flock"].every(cmd => !spawnSync(cmd, ["-V"]).error);

test("standalone TLS setup reuses keys, validates the SAN and fails closed on a broken pair", {skip: !supported}, t => {
  const tmp = mkdtempSync(join(tmpdir(), "checker-tls-test-"));
  t.after(() => rmSync(tmp, {recursive:true, force:true}));
  const dir = join(tmp, "site"), cert = join(dir, "server.crt"), key = join(dir, "server.key");
  const env = {...process.env, CHECKER_TLS_CERT:cert, CHECKER_TLS_KEY:key, CHECKER_TLS_CA:cert, CHECKER_TLS_NAME:""};
  const prepare = overrides => spawnSync("bash",[script, ipv4], {env:{...env,...overrides}, encoding:"utf8"});
  const first = prepare();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout.trim(), ipv4);
  const certBytes = readFileSync(cert);
  const savedKey = readFileSync(key);
  const x = new X509Certificate(certBytes);
  assert.equal(x.checkIP(ipv4), ipv4);
  assert.equal(x.checkIP("127.0.0.1"), "127.0.0.1");
  assert.equal(x.checkHost("localhost"), "localhost");
  assert.equal(statSync(key).mode & 0o077, 0);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(prepare().status, 0);
  assert.deepEqual(readFileSync(cert), certBytes);
  assert.notEqual(prepare({CHECKER_TLS_NAME:"wrong.example.invalid"}).status, 0);
  chmodSync(key, 0o644);
  assert.notEqual(prepare().status, 0);
  chmodSync(key, 0o600);
  rmSync(cert);
  assert.notEqual(prepare().status, 0);
  assert.ok(readFileSync(key).equals(savedKey), "must not replace a private key in an incomplete pair");
});
