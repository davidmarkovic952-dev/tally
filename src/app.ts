import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { z, ZodError } from "zod";
import type { Config } from "./config.js";
import type { Db } from "./db.js";
import { LedgerError } from "./errors.js";
import { idempotent } from "./idempotency.js";
import { sha256 } from "./ids.js";
import {
  balanceAsOf,
  captureHold,
  createAccount,
  createTransaction,
  createTransfer,
  getAccount,
  getTransaction,
  listAccounts,
  listEntries,
  listHolds,
  reconcile,
  releaseIfExpired,
  reverseTransaction,
  serializeAccount,
  voidHold,
} from "./ledger.js";

declare module "fastify" {
  interface FastifyRequest {
    apiKeyId: number;
  }
}

const amount = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const side = z.enum(["debit", "credit"]);
const metadata = z.record(z.string(), z.unknown()).optional();
const idParam = z.object({ id: z.string().min(1).max(64) });

const accountBody = z.object({
  name: z.string().min(1).max(200),
  currency: z.string().regex(/^[A-Z]{3}$/, "ISO 4217 code, e.g. EUR"),
  normal_balance: side,
  allow_negative: z.boolean().optional(),
  metadata,
});

const transactionBody = z.object({
  entries: z
    .array(z.object({ account_id: z.string(), direction: side, amount }))
    .min(2)
    .max(50),
  description: z.string().max(500).optional(),
  metadata,
});

const transferBody = z
  .object({
    debit_account_id: z.string(),
    credit_account_id: z.string(),
    amount,
    description: z.string().max(500).optional(),
    metadata,
    pending: z.boolean().optional(),
    hold_seconds: z.number().int().positive().optional(),
  })
  // hold_seconds only means something for a hold; silently ignoring it would post
  // the money immediately when the client expected a reservation.
  .refine((b) => b.hold_seconds === undefined || b.pending === true, {
    message: "hold_seconds requires pending: true",
    path: ["hold_seconds"],
  });

const captureBody = z.object({ amount: amount.optional() }).default({});
const voidBody = z.object({}).default({});
const reverseBody = z.object({ description: z.string().max(500).optional(), metadata }).default({});

export async function buildApp(db: Db, cfg: Pick<Config, "LOG_LEVEL" | "MAX_HOLD_SECONDS">) {
  const app = Fastify({
    logger: {
      level: cfg.LOG_LEVEL,
      // Never log credentials.
      redact: ["req.headers.authorization"],
    },
    bodyLimit: 256 * 1024,
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof LedgerError) {
      return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message, ...err.details } });
    }
    if (err instanceof ZodError) {
      return reply.code(400).send({ error: { code: "invalid_request", message: "request failed validation", issues: err.issues } });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) {
      return reply.code(status).send({ error: { code: "bad_request", message: (err as Error).message } });
    }
    req.log.error(err);
    return reply.code(500).send({ error: { code: "internal", message: "internal error" } });
  });

  // Fastify's default 404 body has `error` as a plain string, so a client reading
  // `error.code` like for every other failure would get undefined. Keep one shape.
  app.setNotFoundHandler((req, reply) =>
    reply.code(404).send({ error: { code: "route_not_found", message: `no route for ${req.method} ${req.url.split("?")[0]}` } }),
  );

  app.get("/health", async () => {
    await db.query("SELECT 1");
    return { ok: true };
  });

  // Every /v1 route needs a valid API key. Only its SHA-256 is stored.
  app.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.url.startsWith("/v1/")) return;
    const header = req.headers.authorization ?? "";
    const key = header.startsWith("Bearer ") ? header.slice(7) : "";
    const { rows } = key
      ? await db.query<{ id: number }>("SELECT id FROM api_keys WHERE key_hash = $1 AND revoked_at IS NULL", [sha256(key)])
      : { rows: [] };
    if (!rows[0]) {
      return reply.code(401).send({ error: { code: "unauthorized", message: "missing or invalid API key" } });
    }
    req.apiKeyId = rows[0].id;
  });

  const idemKey = (req: FastifyRequest) => {
    const key = req.headers["idempotency-key"];
    if (key === undefined) return undefined;
    if (typeof key !== "string" || key.length < 8 || key.length > 255) {
      throw new LedgerError(400, "invalid_idempotency_key", "Idempotency-Key must be 8-255 characters");
    }
    return key;
  };

  /** Validate, run once per Idempotency-Key, send the (possibly replayed) result. */
  const write =
    <S extends z.ZodTypeAny>(schema: S, successStatus: number, op: (tx: import("./db.js").Tx, body: z.infer<S>) => Promise<unknown>) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      const body = schema.parse(req.body ?? {});
      const result = await idempotent(
        db,
        req.apiKeyId,
        idemKey(req),
        { method: req.method, path: req.url, body },
        async (tx) => ({ status: successStatus, body: await op(tx, body) }),
      );
      if (result.replayed) reply.header("idempotent-replayed", "true");
      return reply.code(result.status).send(result.body);
    };

  // ---- accounts
  app.post(
    "/v1/accounts",
    write(accountBody, 201, async (tx, body) => serializeAccount(await createAccount(tx, body))),
  );

  app.get("/v1/accounts", async (req) => {
    const q = z
      .object({
        limit: z.coerce.number().int().min(1).max(200).default(50),
        cursor: z.string().optional(),
        currency: z.string().regex(/^[A-Z]{3}$/).optional(),
      })
      .parse(req.query);
    return listAccounts(db, q.limit, { cursor: q.cursor, currency: q.currency });
  });

  app.get("/v1/accounts/:id", async (req) => serializeAccount(await getAccount(db, idParam.parse(req.params).id)));

  app.get("/v1/accounts/:id/entries", async (req) => {
    const { id } = idParam.parse(req.params);
    const q = z
      .object({ limit: z.coerce.number().int().min(1).max(200).default(50), cursor: z.string().optional() })
      .parse(req.query);
    return listEntries(db, id, q.limit, q.cursor);
  });

  app.get("/v1/accounts/:id/holds", async (req) => {
    const { id } = idParam.parse(req.params);
    const q = z
      .object({ limit: z.coerce.number().int().min(1).max(200).default(50), cursor: z.string().optional() })
      .parse(req.query);
    return listHolds(db, id, q.limit, q.cursor);
  });

  app.get("/v1/accounts/:id/balance", async (req) => {
    const { id } = idParam.parse(req.params);
    const q = z.object({ as_of: z.coerce.date().optional() }).parse(req.query);
    if (!q.as_of) {
      const a = serializeAccount(await getAccount(db, id));
      return { account_id: id, ...a.balance };
    }
    return balanceAsOf(db, id, q.as_of);
  });

  // ---- transactions & transfers
  app.post(
    "/v1/transactions",
    write(transactionBody, 201, (tx, body) => createTransaction(tx, body)),
  );

  app.post(
    "/v1/transfers",
    write(transferBody, 201, (tx, body) => createTransfer(tx, body, cfg.MAX_HOLD_SECONDS)),
  );

  app.get("/v1/transactions/:id", async (req) => getTransaction(db, idParam.parse(req.params).id));

  // Capture and void go through the same Idempotency-Key handling as every other
  // write, so a client that retries after a timeout gets the original result back
  // instead of a 409 that leaves it guessing whether the first attempt worked.
  app.post("/v1/transactions/:id/capture", async (req, reply) => {
    const { id } = idParam.parse(req.params);
    await releaseIfExpired(db, id);
    return write(captureBody, 201, (tx, body) => captureHold(tx, id, body.amount))(req, reply);
  });

  app.post("/v1/transactions/:id/void", async (req, reply) => {
    const { id } = idParam.parse(req.params);
    return write(voidBody, 200, (tx) => voidHold(tx, id))(req, reply);
  });

  app.post("/v1/transactions/:id/reverse", async (req, reply) => {
    const { id } = idParam.parse(req.params);
    return write(reverseBody, 201, (tx, body) => reverseTransaction(tx, id, body))(req, reply);
  });

  // ---- audit
  app.get("/v1/reconciliation", async () => reconcile(db));

  return app;
}
