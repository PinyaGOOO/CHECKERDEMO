import net from "node:net";
import http from "node:http";
import https from "node:https";
import { X509Certificate } from "node:crypto";

// Only this TCP server listens. HTTP can redirect safe navigation; credentials,
// console upgrades and application responses are accepted only on the TLS path.
export function createWebListener({ key, cert, handler, upgrade }) {
  const identity = new X509Certificate(cert);
  const web = https.createServer({ key, cert, minVersion: "TLSv1.2", handshakeTimeout: 10000 }, handler);
  web.on("upgrade", upgrade);
  const redirect = http.createServer({ headersTimeout: 10000 }, (req, res) => {
    const reject = () => { res.writeHead(400, { Connection: "close", "Cache-Control": "no-store" }); res.end("HTTPS required"); };
    if (!["GET", "HEAD"].includes(req.method) || !req.url.startsWith("/") || /[\\\r\n]/.test(req.url)) return reject();
    const authority = req.headers.host ?? "";
    if (!/^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::\d+)?$/i.test(authority)) return reject();
    const host = authority.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
    if (!(net.isIP(host) ? identity.checkIP(host) : identity.checkHost(host))) return reject();
    const tlsHost = net.isIP(host) === 6 ? `[${host}]` : host;
    res.writeHead(308, { Location: `https://${tlsHost}:${req.socket.localPort}${req.url}`, Connection: "close", "Cache-Control": "no-store" });
    res.end();
  });
  redirect.on("upgrade", (_req, socket) => socket.destroy());
  const listener = net.createServer({ pauseOnConnect: true }, socket => {
    socket.setTimeout(8000);
    const timeout = () => socket.destroy();
    socket.once("timeout", timeout);
    socket.once("error", () => socket.destroy());
    socket.once("readable", () => {
      const first = socket.read(1);
      if (!first) return socket.destroy();
      socket.off("timeout", timeout);
      socket.setTimeout(0);
      socket.unshift(first);
      if (first[0] === 22) web.emit("connection", socket);
      else if (first[0] >= 65 && first[0] <= 90) {
        redirect.emit("connection", socket);
        socket.resume();
      } else socket.destroy();
    });
  });
  return listener;
}
