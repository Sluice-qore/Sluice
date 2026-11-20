import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isAddress } from "viem";
import type { Address } from "@exitgov/core";

export type Handler = (req: IncomingMessage, url: URL, body: unknown) => Promise<unknown> | unknown;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function addressParam(v: unknown): Address {
  if (typeof v !== "string" || !isAddress(v)) throw new HttpError(400, "bad address");
  return v.toLowerCase() as Address;
}

const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x));

export function serve(port: number, routes: Record<string, Handler>) {
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-headers", "content-type, authorization");
    if (req.method === "OPTIONS") return void res.writeHead(204).end();
    const url = new URL(req.url ?? "/", "http://localhost");
    const route = routes[`${req.method} ${url.pathname.split("/").slice(0, 2).join("/")}`];
    try {
      if (!route) throw new HttpError(404, "not found");
      let body: unknown;
      if (req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        if (Buffer.concat(chunks).length > 64_000) throw new HttpError(413, "body too large");
        body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      }
      const out = await route(req, url, body);
      res.writeHead(200, { "content-type": "application/json" }).end(json(out));
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      res.writeHead(status, { "content-type": "application/json" }).end(json({ error: (e as Error).message }));
    }
  });
  server.listen(port);
  return server;
}
