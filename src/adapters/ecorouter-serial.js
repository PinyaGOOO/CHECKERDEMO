import net from "node:net";

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export function cleanTerminalOutput(value) {
  return value
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[78]/g, "")
    .replace(/\r/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
}

function stripPagerMarkers(value) {
  return value
    .replace(/--More--(?:\(byte\s+\d+\))?/gi, "")
    .replace(/\[K/g, "");
}

function cliPromptVisible(value) {
  const lines = cleanTerminalOutput(value).split("\n");
  // EcoRouter's pager erases its footer with CR + CSI K. The transcript
  // still contains "--More--(END)ecorouter>" on one line after ANSI removal.
  const tail = lines.slice(-3).join("\n").trimEnd();
  return /(?:^|\n)(?:--More--(?:\(byte\s+\d+\))?|\(END\))*[A-Za-z0-9_.-]+(?:\([^\n)]*\))?[>#]$/i.test(tail);
}

export function parseEcoRouterLogin(value) {
  const cleaned = cleanTerminalOutput(value);
  if (/Login incorrect|authentication failed/i.test(cleaned)) {
    return { authenticated: false, privileged: false };
  }
  const prompt = cleaned
    .split("\n")
    .map((line) => line.trimEnd())
    .reverse()
    .find((line) => /^[A-Za-z0-9_.()-]+(?:\([^\n)]*\))?[>#]\s*$/.test(line));
  return {
    authenticated: Boolean(prompt),
    privileged: Boolean(prompt?.trimEnd().endsWith("#"))
  };
}

export function parseEcoRouterHostname(value) {
  const cleaned = cleanTerminalOutput(value);
  const configured = cleaned.match(/^\s*hostname\s+(\S+)\s*$/im)?.[1];
  if (configured) return configured;
  const commandOffset = cleaned.toLowerCase().lastIndexOf("show hostname");
  if (commandOffset < 0) {
    // The factory config on these routers has no hostname directive. The
    // authenticated CLI still shows the effective name, e.g. (END)ecorouter>.
    // Never infer it from a generic single-word configuration line.
    return cleaned.trimEnd().match(/(?:^|\n)(?:\(END\))?([A-Za-z0-9_.-]+)[>#]$/)?.[1] || null;
  }
  const response = cleaned.slice(commandOffset + "show hostname".length);
  const lines = response.split("\n").map((line) => line.trim()).filter(Boolean);
  const candidates = lines.filter((line) =>
    /^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(line)
    && !/^(Password|login|admin|enable|end|exit|quit)$/i.test(line)
  );
  return candidates[0] || null;
}

export class EcoRouterSerialAdapter {
  constructor({ socketDirectory = "/var/run/qemu-server", timeout = 8_000, connect = net.createConnection } = {}) {
    this.socketDirectory = socketDirectory;
    this.timeout = timeout;
    this.connect = connect;
    this.busy = new Set();
    this.runningConfigCache = new Map();
    this.usersLocalDbCache = new Map();
  }

  beginSnapshot() {
    this.runningConfigCache.clear();
    this.usersLocalDbCache.clear();
  }

  // A serial0 stream is shared with qm terminal and the browser. Never adopt
  // or log out an existing shell, and send credentials once per prompt only.
  async withLogin(vmid, credentials, work, rejectAsFalse = false) {
    if (this.busy.has(vmid)) throw new Error("Serial-консоль уже занята проверкой");
    this.busy.add(vmid);
    let socket;
    try {
      socket = this.connect({ path: `${this.socketDirectory}/${vmid}.serial0` });
      let connected = false, closed = false, failure, screen = "", ownPrompt = false;
      socket.on("connect", () => { connected = true; });
      socket.on("close", () => { closed = true; });
      socket.on("error", err => { failure = err; });
      socket.setEncoding("utf8");
      socket.on("data", text => {
        if (screen.length + text.length > 2 * 1024 * 1024) {
          failure = new Error("Слишком большой ответ serial"); socket.destroy(); return;
        }
        screen += text;
      });
      const waitFor = async (probe, reason, timeout = this.timeout) => {
        const deadline = Date.now() + timeout;
        do {
          if (failure) throw failure;
          const result = probe(screen);
          if (result) return result;
          if (closed) throw new Error("Соединение с serial закрыто");
          if (Date.now() >= deadline) break;
          await delay(35);
        } while (true);
        throw new Error(reason);
      };
      // Discard the previous phase before writing, not after a blind sleep.
      const send = value => { screen = ""; socket.write(value); };
      const login = text => /(?:^|\n)[^\n]*(?:login|username):\s*$/i.test(cleanTerminalOutput(text));
      const password = text => /(?:^|\n)[^\n]*password:\s*$/i.test(cleanTerminalOutput(text));
      const rejected = text => /(?:Login incorrect|authentication failed|access denied)/i.test(cleanTerminalOutput(text));
      await waitFor(() => connected, "Не удалось подключиться к serial");
      // Many getty instances print nothing when reconnecting. A single CR is
      // enough; CRLF can submit an extra blank response to the next question.
      const initial = text => login(text) ? "login" : (password(text) || cliPromptVisible(text)) && "busy";
      if (!initial(screen)) { await delay(100); if (!initial(screen)) socket.write("\r"); }
      if (await waitFor(initial, "EcoRouter не показал приглашение login:") !== "login") {
        throw new Error("Serial-консоль занята открытым сеансом; чужой сеанс не изменён");
      }
      send(credentials.username + "\r");
      const next = await waitFor(text => rejected(text) ? "denied" : password(text) && "password",
        "EcoRouter не показал приглашение пароля");
      if (next === "password") send(credentials.password + "\r");
      const result = next === "denied" ? "denied" : await waitFor(
        text => rejected(text) ? "denied" : cliPromptVisible(text) && "ok",
        "EcoRouter не подтвердил вход в CLI");
      if (result === "denied") {
        if (rejectAsFalse) return false;
        throw new Error("EcoRouter отклонил учётные данные консоли из описания VM");
      }
      ownPrompt = true;
      const privileged = cleanTerminalOutput(screen).trimEnd().endsWith("#");
      try {
        return await work({ send, waitFor, socket, privileged, setReady(value) { ownPrompt = value; } });
      } finally {
        if (!ownPrompt && !closed && !failure) {
          // Interrupt only our own outstanding show command on this already
          // authenticated connection, never a pre-existing operator session.
          send("\x03");
          ownPrompt = await waitFor(cliPromptVisible, "Нет ответа CLI", Math.min(800, this.timeout)).catch(() => false);
        }
        if (ownPrompt && !closed && !failure) {
          send("exit\r");
          // Do not mistake login: from the previous exchange for logout.
          await waitFor(text => login(text) || closed, "EcoRouter не подтвердил завершение сеанса", Math.min(3000, this.timeout));
        }
      }
    } finally {
      socket?.destroy();
      this.busy.delete(vmid);
    }
  }

  async runCommand(vmid, credentials, command, wait = 900) {
    return this.withLogin(vmid, credentials, async ({ send, waitFor, socket, setReady }) => {
      let pagers = 0;
      setReady(false);
      send(command + "\r");
      const output = await waitFor(raw => {
        const text = cleanTerminalOutput(raw);
        if (cliPromptVisible(text)) return text;
        const count = (text.match(/--More--/gi) || []).length;
        while (pagers < count) { socket.write(" "); pagers++; }
        return false;
      }, "Неполный ответ EcoRouter: CLI не вернул приглашение после команды", Math.max(this.timeout, wait + 8000));
      setReady(true);
      const full = stripPagerMarkers(output);
      if (/^(?:%\s*(?:invalid|unknown|incomplete|ambiguous|unrecognized|permission|error)|(?:command not found|permission denied|authorization failed))/im.test(full)) {
        throw new Error("EcoRouter отклонил команду проверки");
      }
      return full;
    });
  }

  async getHostname(vmid, credentials) {
    const output = await this.getRunningConfig(vmid, credentials);
    const hostname = parseEcoRouterHostname(output);
    if (!hostname) throw new Error("EcoRouter did not return hostname");
    return hostname;
  }

  async getIpInterfaceBrief(vmid, credentials) {
    return this.getRunningConfig(vmid, credentials);
  }

  async getNetworkConfiguration(vmid, credentials) {
    return this.getRunningConfig(vmid, credentials);
  }

  async getRunningConfig(vmid, credentials) {
    if (!this.runningConfigCache.has(vmid)) {
      const pending = this.runCommand(vmid, credentials, "show running-config", 2_500);
      this.runningConfigCache.set(vmid, pending);
    }
    return this.runningConfigCache.get(vmid);
  }

  async getUsersLocalDb(vmid, credentials) {
    if (!this.usersLocalDbCache.has(vmid)) {
      const pending = this.runCommand(vmid, credentials, "show users localdb", 900);
      this.usersLocalDbCache.set(vmid, pending);
    }
    return this.usersLocalDbCache.get(vmid);
  }

  async testCredentials(vmid, credentials, { requirePrivileged = false } = {}) {
    return this.withLogin(vmid, credentials, ({ privileged }) => !requirePrivileged || privileged, true);
  }
}
