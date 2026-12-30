import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { revokeApiKeys } from "../src/api-keys.js";
import { newApiKey, sha256 } from "../src/ids.js";
import { call, type Ctx, setup, teardown } from "./helpers.js";

let ctx: Ctx;
beforeEach(async () => {
  if (ctx) await teardown(ctx);
  ctx = await setup();
});
afterAll(() => teardown(ctx));

const get = (key: string) =>
  ctx.app.inject({ method: "GET", url: "/v1/reconciliation", headers: { authorization: `Bearer ${key}` } });

async function addKey(name: string) {
  const key = newApiKey();
  await ctx.db.query("INSERT INTO api_keys (name, key_hash) VALUES ($1, $2)", [name, sha256(key)]);
  return key;
}

describe("API key revocation", () => {
  it("a revoked key is refused on the next request, other keys keep working", async () => {
    const key = await addKey("billing");
    expect((await get(key)).statusCode).toBe(200);

    expect(await revokeApiKeys(ctx.db, key)).toBe(1);
    const res = await get(key);
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("unauthorized");
    expect((await call(ctx, "GET", "/v1/reconciliation")).status).toBe(200);
  });

  it("revoking by name revokes every active key with that name and only those", async () => {
    const a = await addKey("billing");
    const b = await addKey("billing");
    const other = await addKey("payouts");

    expect(await revokeApiKeys(ctx.db, "billing")).toBe(2);
    expect((await get(a)).statusCode).toBe(401);
    expect((await get(b)).statusCode).toBe(401);
    expect((await get(other)).statusCode).toBe(200);
  });

  it("reports zero for an unknown or already revoked key and keeps the first revocation time", async () => {
    const key = await addKey("billing");
    expect(await revokeApiKeys(ctx.db, "tly_unknown")).toBe(0);
    expect(await revokeApiKeys(ctx.db, key)).toBe(1);
    const before = await ctx.db.query("SELECT revoked_at FROM api_keys WHERE key_hash = $1", [sha256(key)]);
    expect(await revokeApiKeys(ctx.db, key)).toBe(0);
    const after = await ctx.db.query("SELECT revoked_at FROM api_keys WHERE key_hash = $1", [sha256(key)]);
    expect(after.rows[0].revoked_at).toEqual(before.rows[0].revoked_at);
  });
});
