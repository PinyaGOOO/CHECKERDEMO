function errorSummary(error) {
  return String(error.stderr || error.message || error).trim().split(/\r?\n/)[0];
}

function upsertCheck(device, id, values) {
  let check = device.checks.find((item) => item.id === id);
  if (!check) {
    check = { id };
    device.checks.push(check);
  }
  Object.assign(check, values);
  return check;
}

function setResult(check, status, evidence, duration) {
  Object.assign(check, {
    status,
    score: status === "pass" ? check.maxScore : 0,
    source: status === "unknown" ? "unavailable" : "live",
    evidence,
    duration
  });
}

function reportResult(report, device, check) {
  const label = check.status === "pass" ? "выполнено" : check.status === "fail" ? "ошибка" : "недоступно";
  report({ kind: "result", vmid: device.vmid, device: device.name, check: { ...check }, message: `${check.title}: ${label} · ${check.evidence}` });
}

export function parseEcoRouterUser(config, username) {
  const escaped = username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const start = config.search(new RegExp(`^username\\s+${escaped}\\s*$`, "im"));
  if (start < 0) return null;
  const block = config.slice(start).split(/\r?\n(?=\S)/)[0];
  return {
    passwordConfigured: /^\s+password\s+\S+/im.test(block),
    role: block.match(/^\s+role\s+(\S+)/im)?.[1] || null
  };
}

export function parseEcoRouterLocalUser(output, username) {
  const escaped = username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const start = output.search(new RegExp(`^User:\\s*${escaped}\\s*$`, "im"));
  if (start < 0) return null;
  const block = output.slice(start).split(/\r?\n(?=User:|[A-Za-z0-9_.()-]+[>#]\s*$)/m)[0];
  return {
    role: block.match(/^\s+([A-Za-z0-9_-]+)\s+'[^']*'\s*$/im)?.[1] || null
  };
}

async function collectLinuxUser(vmid, adapter, report) {
  try {
    report({ kind: "command", vmid, command: "getent passwd sshuser; sudo -n true", message: `Проверяем sshuser на VM ${vmid}` });
    const script = [
      "uid=$(id -u sshuser 2>/dev/null || true)",
      "groups=$(id -nG sshuser 2>/dev/null || true)",
      "hash=$(getent shadow sshuser 2>/dev/null | cut -d: -f2)",
      "password=no",
      // q{} keeps the rubric's literal @ intact; a Perl double-quoted string interpolates it.
      "if test -n \"$hash\" && test \"$hash\" != '!' && test \"$hash\" != '*'; then command -v perl >/dev/null || exit 2; HASH=\"$hash\" perl -e 'exit(crypt(q{P@ssw0rd}, $ENV{HASH}) eq $ENV{HASH} ? 0 : 1)' 2>/dev/null && password=yes; fi",
      "sudo_ok=no",
      "runuser -u sshuser -- sudo -n true >/dev/null 2>&1 && sudo_ok=yes",
      "printf 'UID=%s\\nGROUPS=%s\\nPASSWORD=%s\\nSUDO=%s\\n' \"$uid\" \"$groups\" \"$password\" \"$sudo_ok\""
    ].join("; ");
    const response = await adapter.guestExec(vmid, "/bin/sh", ["-lc", script]);
    const output = response["out-data"] || "";
    if ((response.exitcode ?? response["exit-code"]) !== 0 || !/^UID=\d*$/m.test(output) ||
        !/^PASSWORD=(?:yes|no)$/m.test(output) || !/^SUDO=(?:yes|no)$/m.test(output)) {
      throw new Error("Гостевая система не вернула полный результат проверки учётной записи");
    }
    return {
      uid: Number(output.match(/^UID=(\d+)/m)?.[1] || 0),
      password: /^PASSWORD=yes$/m.test(output),
      sudo: /^SUDO=yes$/m.test(output),
      error: null
    };
  } catch (error) {
    return { error: errorSummary(error) };
  }
}

export async function applyUserChecks(assessment, adapter, serial, report = () => {}) {
  const byVmid = new Map(assessment.devices.map((device) => [device.vmid, device]));
  const startedAt = performance.now();
  const duration = () => Math.max(1, Math.round(performance.now() - startedAt));

  const linuxUsers = new Map(await Promise.all([104, 105].map(async (vmid) => [vmid, await collectLinuxUser(vmid, adapter, report)])));
  for (const vmid of [104, 105]) {
    const device = byVmid.get(vmid);
    const result = linuxUsers.get(vmid);
    const check = upsertCheck(device, `${device.id}-sshuser`, {
      title: "Пользователь sshuser",
      maxScore: 2,
      method: "QEMU Guest Agent · id + sudo",
      expected: "UID=2026 · пароль установлен · sudo выполняется без запроса пароля"
    });
    if (result.error) setResult(check, "unknown", `QGA недоступен · ${result.error}`, duration());
    else {
      const valid = result.uid === 2026 && result.password && result.sudo;
      setResult(check, valid ? "pass" : "fail", `UID=${result.uid || "нет"} · пароль=${result.password ? "верный" : "не подтверждён"} · sudo без пароля=${result.sudo ? "да" : "нет"}`, duration());
    }
    reportResult(report, device, check);
  }

  for (const vmid of [101, 102]) {
    const device = byVmid.get(vmid);
    const prefix = vmid === 101 ? "hq" : "br";
    const check = upsertCheck(device, `${prefix}-net-admin`, {
      title: "Пользователь net_admin",
      maxScore: 2,
      method: "EcoRouter serial CLI · проверка входа",
      expected: "net_admin · роль admin · пароль подтверждён входом"
    });
    try {
      const credentials = await adapter.vmConsoleCredentials(vmid);
      const config = await serial.getRunningConfig(vmid, credentials);
      const configUser = parseEcoRouterUser(config, "net_admin");
      const localDb = await serial.getUsersLocalDb(vmid, credentials);
      const localUser = parseEcoRouterLocalUser(localDb, "net_admin");
      // Different releases may omit accounts from running-config. Only a
      // recognizable, complete local database can prove that a user is absent.
      if (!localUser && !configUser && !/^\s*User:\s*\S+/im.test(localDb)) {
        throw new Error("Формат вывода локальной БД EcoRouter не подтверждён");
      }
      const userExists = Boolean(localUser || configUser);
      // Do not attempt a login for an account which is known not to exist.
      const login = userExists && await serial.testCredentials(
        vmid,
        { username: "net_admin", password: "P@ssw0rd" }
      );
      const role = localUser?.role || configUser?.role || null;
      const valid = Boolean(login && role?.toLowerCase() === "admin");
      setResult(check, valid ? "pass" : "fail", `локальная БД: net_admin=${localUser || configUser ? "есть" : "нет"}, роль=${role || "нет"} · пароль и вход=${login ? "подтверждены" : "не подтверждены"}`, duration());
    } catch (error) {
      setResult(check, "unknown", `Serial CLI недоступен · ${errorSummary(error)}`, duration());
    }
    reportResult(report, device, check);
  }
}

