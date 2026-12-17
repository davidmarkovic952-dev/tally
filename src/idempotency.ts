import type { Db, Tx } from "./db.js";
import { inTx } from "./db.js";
import { LedgerError } from "./errors.js";
import { sha256 } from "./ids.js";

export interface Result {
  status: number;
  body: unknown;
  replayed?: boolean;
}

/** JSON with sorted keys, so {"a":1,"b":2} and {"b":2,"a":1} hash the same. */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const keys = Object.keys(value as object).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
}

/**
 * Runs a write at most once per (API key, Idempotency-Key).
 *
 * The advisory lock is the part that matters under concurrency: two identical
 * requests arriving at the same moment would both find no stored response and
 * both execute. With the lock, the second one waits until the first commits,
 * then finds the stored response and replays it.
 *
 * Business errors (insufficient funds, ...) are stored too, like Stripe does: a
 * retry with the same key gets the same answer instead of a different outcome.
 * The failed work itself is rolled back to a savepoint first.
 */
export async function idempotent(
  db: Db,
  apiKeyId: number,
  key: string | undefined,
  request: { method: string; path: string; body: unknown },
  run: (tx: Tx) => Promise<Result>,
): Promise<Result> {
  if (!key) {
    // No key: just run it. A failure rolls the whole transaction back first.
    try {
      return await inTx(db, run);
    } catch (err) {
      if (err instanceof LedgerError) return errorResult(err);
      throw err;
    }
  }

  const requestHash = sha256(canonical([request.method, request.path, request.body]));
  return inTx(db, async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${apiKeyId}:${key}`]);

    const { rows } = await tx.query(
      "SELECT request_hash, status_code, response FROM idempotency_keys WHERE api_key_id = $1 AND key = $2",
      [apiKeyId, key],
    );
    const stored = rows[0];
    if (stored) {
      if (!Buffer.from(stored.request_hash).equals(requestHash)) {
        return errorResult(
          new LedgerError(422, "idempotency_key_reused", "this Idempotency-Key was already used with a different request"),
        );
      }
      return { status: stored.status_code, body: stored.response, replayed: true };
    }

    await tx.query("SAVEPOINT work");
    let result: Result;
    try {
      result = await run(tx);
      await tx.query("RELEASE SAVEPOINT work");
    } catch (err) {
      if (!(err instanceof LedgerError)) throw err;
      await tx.query("ROLLBACK TO SAVEPOINT work");
      result = errorResult(err);
    }

    await tx.query(
      `INSERT INTO idempotency_keys (api_key_id, key, request_hash, status_code, response)
       VALUES ($1, $2, $3, $4, $5)`,
      [apiKeyId, key, requestHash, result.status, JSON.stringify(result.body)],
    );
    return result;
  });
}

export const errorResult = (err: LedgerError): Result => ({
  status: err.statusCode,
  body: { error: { code: err.code, message: err.message, ...err.details } },
});

export async function purgeIdempotencyKeys(db: Db, ttlHours: number) {
  const { rowCount } = await db.query(
    "DELETE FROM idempotency_keys WHERE created_at < now() - make_interval(hours => $1)",
    [ttlHours],
  );
  return rowCount ?? 0;
}
