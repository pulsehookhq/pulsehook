// Minimal downstream consumer for local verification of deliveries.
//   POST /ok            -> 200
//   POST /status/<code> -> <code>
//   POST /flaky         -> 503 twice, then 200 (per event id)
//   POST /redirect-metadata -> 302 to the cloud metadata address (SSRF probe)
//   GET  /received      -> JSON log of received deliveries (headers subset, body size)
import { createServer } from "node:http";

const received = [];
const flakyCounts = new Map();

createServer((req, res) => {
  const chunks = [];

  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const url = new URL(req.url ?? "/", "http://echo");

    if (req.method === "GET" && url.pathname === "/received") {
      res.writeHead(200, { "content-type": "application/json" });

      return res.end(JSON.stringify(received));
    }

    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200);

      return res.end("ok");
    }

    const body = Buffer.concat(chunks);
    const eventId = req.headers["x-pulsehook-event-id"] ?? null;

    received.push({
      path: url.pathname,
      eventId,
      attempt: req.headers["x-pulsehook-delivery-attempt"] ?? null,
      idempotencyKey: req.headers["idempotency-key"] ?? null,
      hasAuthorization: Boolean(req.headers.authorization),
      bytes: body.length,
      at: new Date().toISOString(),
    });

    if (url.pathname === "/redirect-metadata") {
      res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });

      return res.end();
    }

    if (url.pathname === "/flaky") {
      const n = (flakyCounts.get(eventId) ?? 0) + 1;

      flakyCounts.set(eventId, n);
      res.writeHead(n <= 2 ? 503 : 200);

      return res.end();
    }

    const m = /^\/status\/(\d{3})$/.exec(url.pathname);

    res.writeHead(m ? Number(m[1]) : 200);
    res.end();
  });
}).listen(8080, "0.0.0.0");
