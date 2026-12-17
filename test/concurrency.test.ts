import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { balance, call, type Ctx, deposit, pay, setup, teardown, wallets } from "./helpers.js";

let ctx: Ctx;
beforeEach(async () => {
  if (ctx) await teardown(ctx);
  ctx = await setup();
});
afterAll(() => teardown(ctx));

const statuses = (results: { status: number }[]) =>
  results.reduce<Record<number, number>>((acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + 1 }), {});

describe("under concurrency", () => {
  it("50 simultaneous payments against money for 10: exactly 10 go through", async () => {
    const w = await wallets(ctx, "ana", "shop");
    await deposit(ctx, w.bank!, w.ana!, 1_000);

    const results = await Promise.all(Array.from({ length: 50 }, () => pay(ctx, w.ana!, w.shop!, 100)));

    expect(statuses(results)).toEqual({ 201: 10, 422: 40 });
    expect(await balance(ctx, w.ana!)).toEqual({ posted: 0, pending_out: 0, available: 0 });
    expect((await balance(ctx, w.shop!)).posted).toBe(1_000);
    expect((await call(ctx, "GET", "/v1/reconciliation")).body.ok).toBe(true);
  });

  it("A->B and B->A at the same time never deadlock", async () => {
    const w = await wallets(ctx, "a", "b");
    await deposit(ctx, w.bank!, w.a!, 10_000);
    await deposit(ctx, w.bank!, w.b!, 10_000);

    const results = await Promise.all(
      Array.from({ length: 200 }, (_, i) => (i % 2 ? pay(ctx, w.a!, w.b!, 7) : pay(ctx, w.b!, w.a!, 7))),
    );

    expect(statuses(results)).toEqual({ 201: 200 });
    expect((await balance(ctx, w.a!)).posted + (await balance(ctx, w.b!)).posted).toBe(20_000);
    expect((await call(ctx, "GET", "/v1/reconciliation")).body.ok).toBe(true);
  });

  it("the same Idempotency-Key sent 10 times at once executes exactly once", async () => {
    const w = await wallets(ctx, "ana", "shop");
    await deposit(ctx, w.bank!, w.ana!, 1_000);
    const headers = { "idempotency-key": "order-1042-payment" };

    const results = await Promise.all(Array.from({ length: 10 }, () => pay(ctx, w.ana!, w.shop!, 300, {}, headers)));

    expect(statuses(results)).toEqual({ 201: 10 });
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    expect(results.filter((r) => r.headers["idempotent-replayed"] === "true")).toHaveLength(9);
    expect((await balance(ctx, w.ana!)).posted).toBe(700);
  });

  it("rejects an Idempotency-Key reused for a different request", async () => {
    const w = await wallets(ctx, "ana", "shop");
    await deposit(ctx, w.bank!, w.ana!, 1_000);
    const headers = { "idempotency-key": "reused-key-123" };
    expect((await pay(ctx, w.ana!, w.shop!, 100, {}, headers)).status).toBe(201);
    const second = await pay(ctx, w.ana!, w.shop!, 999, {}, headers);
    expect(second.status).toBe(422);
    expect(second.body.error.code).toBe("idempotency_key_reused");
  });

  it("replays a stored failure instead of a different outcome", async () => {
    const w = await wallets(ctx, "ana", "shop");
    const headers = { "idempotency-key": "retry-after-topup" };
    expect((await pay(ctx, w.ana!, w.shop!, 500, {}, headers)).status).toBe(422);
    await deposit(ctx, w.bank!, w.ana!, 1_000);

    const retry = await pay(ctx, w.ana!, w.shop!, 500, {}, headers);
    expect(retry.status).toBe(422);
    expect(retry.headers["idempotent-replayed"]).toBe("true");
    expect((await balance(ctx, w.ana!)).posted).toBe(1_000);
  });
});
