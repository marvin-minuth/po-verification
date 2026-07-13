import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import Fastify from "fastify";
import { loadDotEnv } from "../lib/dotenv.js";
import { initDb } from "./db.js";
import { addClient, removeClient } from "./events.js";
import { registerApiRoutes } from "./routes/api.js";
import { registerUiRoutes } from "./routes/ui.js";

loadDotEnv();

const PORT = Number(process.env.PORT ?? 3000);
const API_KEY = process.env.ERP_API_KEY ?? "dev-local-key";

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, "public");

const STATIC_TYPES: Record<string, string> = {
  "style.css": "text/css; charset=utf-8",
  "app.js": "application/javascript; charset=utf-8",
};

async function main(): Promise<void> {
  // Open + migrate the database before serving.
  initDb();

  const app = Fastify({
    logger: { level: "info", transport: undefined },
    bodyLimit: 20 * 1024 * 1024, // PDFs arrive base64-encoded in POST /api/confirmations
  });

  // X-API-Key gate for every /api/* route except the SSE stream.
  app.addHook("onRequest", async (req, reply) => {
    const path = req.url.split("?")[0];
    if (path.startsWith("/api/") && path !== "/api/events") {
      if (req.headers["x-api-key"] !== API_KEY) {
        return reply.code(401).send({ error: "unauthorized" });
      }
    }
  });

  // Static assets (whitelisted).
  app.get("/public/:file", async (req, reply) => {
    const file = (req.params as { file: string }).file;
    const type = STATIC_TYPES[file];
    if (!type) return reply.code(404).send({ error: "not_found" });
    try {
      const buf = readFileSync(join(publicDir, file));
      reply.type(type).header("Cache-Control", "no-cache").send(buf);
    } catch {
      reply.code(404).send({ error: "not_found" });
    }
  });

  // Server-Sent-Events stream (no auth — consumed by the browser).
  app.get("/api/events", (req, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    reply.raw.write("retry: 3000\n\n");
    reply.raw.write(": connected\n\n");
    addClient(reply.raw);
    const heartbeat = setInterval(() => {
      try {
        reply.raw.write(": ping\n\n");
      } catch {
        /* connection gone; cleanup on close */
      }
    }, 25000);
    req.raw.on("close", () => {
      clearInterval(heartbeat);
      removeClient(reply.raw);
    });
  });

  await registerApiRoutes(app);
  await registerUiRoutes(app);

  try {
    await app.listen({ port: PORT, host: "0.0.0.0" });
    app.log.info(`TimberCore ERP listening on http://localhost:${PORT}`);
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
