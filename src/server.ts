import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createPool, migrate } from "./db.js";
import { purgeIdempotencyKeys } from "./idempotency.js";
import { expireHolds } from "./ledger.js";

const cfg = loadConfig();
const db = createPool(cfg.DATABASE_URL);
await migrate(db);

const app = await buildApp(db, cfg);

// Background sweeper: release expired holds, drop old idempotency records.
// Safe to run on every instance (SKIP LOCKED / plain DELETE).
let sweeping = false;
const timer = setInterval(async () => {
  if (sweeping) return;
  sweeping = true;
  try {
    const expired = await expireHolds(db);
    const purged = await purgeIdempotencyKeys(db, cfg.IDEMPOTENCY_TTL_HOURS);
    if (expired || purged) app.log.info({ expired, purged }, "sweep");
  } catch (err) {
    app.log.error(err, "sweep failed");
  } finally {
    sweeping = false;
  }
}, cfg.EXPIRE_EVERY_MS);

async function shutdown(signal: string) {
  app.log.info({ signal }, "shutting down");
  clearInterval(timer);
  await app.close();
  await db.end();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

await app.listen({ port: cfg.PORT, host: cfg.HOST });
