// Framing used by Proxmox termproxy; the length in a data frame is in UTF-8 bytes.
export function inputFrame(data) {
  return "0:" + new TextEncoder().encode(data).length + ":" + data;
}
export function sizeFrame(cols, rows) {
  return "1:" + cols + ":" + rows + ":";
}
export function consoleUrl(origin, path) {
  const base = new URL(origin);
  if (base.protocol !== "https:" || !/^\/api\/console\/socket\/[A-Za-z0-9_-]+$/.test(path)) {
    throw new Error("Недопустимый адрес защищённой консоли");
  }
  const target = new URL(path, base);
  target.protocol = "wss:";
  return target.href;
}
export function serialReceiver(onReady, onData) {
  let matched = 0;
  return (bytes) => {
    let offset = 0;
    while (matched < 2 && offset < bytes.length) {
      if (bytes[offset++] !== [79, 75][matched++]) throw new Error("Proxmox не подтвердил билет консоли");
      if (matched === 2) onReady();
    }
    if (offset < bytes.length) onData(bytes.subarray(offset));
  };
}
