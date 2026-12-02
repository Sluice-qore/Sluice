import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, request } from "node:http";
import { extname, join, resolve } from "node:path";

const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
};

/**
 * One address for a hosted deployment: /api/<port>/… goes to the service on that port, and
 * anything else is a file of the built page, which is built with VITE_SERVICES=/api.
 */
export function runGateway(port: number, servicePorts: number[], dist: string) {
  const root = resolve(dist);
  createServer((req, res) => {
    const api = /^\/api\/(\d+)(\/.*)?$/.exec(req.url ?? "/");
    if (api) {
      const target = Number(api[1]);
      if (!servicePorts.includes(target)) return void res.writeHead(404).end();
      const upstream = request({ host: "127.0.0.1", port: target, path: api[2] ?? "/", method: req.method, headers: req.headers }, (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      });
      upstream.on("error", () => (res.headersSent ? res : res.writeHead(502)).end());
      return void req.pipe(upstream);
    }
    const path = join(root, new URL(req.url ?? "/", "http://localhost").pathname);
    const file = existsSync(path) && statSync(path).isFile() ? path : join(root, "index.html");
    res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" });
    createReadStream(file).pipe(res);
  }).listen(port);
  console.log(`gateway on ${port}: the page from ${root}, services ${servicePorts.join(", ")} under /api/<port>`);
}
