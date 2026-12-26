import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { balance, call, type Ctx, deposit, pay, setup, teardown, wallets } from "./helpers.js";

let ctx: Ctx;
beforeEach(async () => {
  if (ctx) await teardown(ctx);
  ctx = await setup();
});
afterAll(() => teardown(ctx));

const reverse = (id: string, body: object = {}, headers = {}) =>
  call(ctx, "POST", `/v1/transactions/${id}/reverse`, body, headers);

describe("reversals", () => {
  it("books the mirror transaction and restores both balances", async () => {
    const w = await wallets(ctx, "ana", "marko");
    await deposit(ctx, w.bank!, w.ana!, 1_000);
    const t = (await pay(ctx, w.ana!, w.marko!, 400)).body;

    const r = await reverse(t.id, { description: "sent to the wrong wallet" });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ status: "posted", parent_id: t.id, description: "sent to the wrong wallet" });
    expect(r.body.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account_id: w.ana, direction: "credit", amount: 400 }),
        expect.objectContaining({ account_id: w.marko, direction: "debit", amount: 400 }),
      ]),
    );
    expect(await balance(ctx, w.ana!)).toEqual({ posted: 1_000, pending_out: 0, available: 1_000 });
    expect((await balance(ctx, w.marko!)).posted).toBe(0);
    expect((await call(ctx, "GET", "/v1/reconciliation")).body.ok).toBe(true);
  });

  it("reverses every leg of a multi-leg transaction", async () => {
    const w = await wallets(ctx, "buyer", "seller", "fees");
    await deposit(ctx, w.bank!, w.buyer!, 5_000);
    const split = await call(ctx, "POST", "/v1/transactions", {
      entries: [
        { account_id: w.buyer, direction: "debit", amount: 5_000 },
        { account_id: w.seller, direction: "credit", amount: 4_750 },
        { account_id: w.fees, direction: "credit", amount: 250 },
      ],
    });
    const r = await reverse(split.body.id);
    expect(r.status).toBe(201);
    expect(r.body.entries).toHaveLength(3);
    expect((await balance(ctx, w.buyer!)).posted).toBe(5_000);
    expect((await balance(ctx, w.seller!)).posted).toBe(0);
    expect((await balance(ctx, w.fees!)).posted).toBe(0);
  });

  it("reverses a transaction only once, even when two requests race", async () => {
    const w = await wallets(ctx, "ana", "marko");
    await deposit(ctx, w.bank!, w.ana!, 1_000);
    const t = (await pay(ctx, w.ana!, w.marko!, 400)).body;

    const results = await Promise.all([reverse(t.id), reverse(t.id), reverse(t.id)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    const loser = results.find((r) => r.status === 409)!;
    const winner = results.find((r) => r.status === 201)!;
    expect(loser.body.error).toMatchObject({ code: "already_reversed", reversal_id: winner.body.id });
    expect(await balance(ctx, w.ana!)).toMatchObject({ posted: 1_000 });
  });

  it("refuses when the receiver has already spent the money", async () => {
    const w = await wallets(ctx, "ana", "marko", "shop");
    await deposit(ctx, w.bank!, w.ana!, 1_000);
    const t = (await pay(ctx, w.ana!, w.marko!, 400)).body;
    await pay(ctx, w.marko!, w.shop!, 300);

    const r = await reverse(t.id);
    expect(r.status).toBe(422);
    expect(r.body.error).toMatchObject({ code: "insufficient_funds", account_id: w.marko, available: 100, required: 400 });
    const { rows } = await ctx.db.query("SELECT count(*)::int AS n FROM transactions WHERE parent_id = $1", [t.id]);
    expect(rows[0].n).toBe(0);
  });

  it("only reverses posted transactions; a captured hold is reversed through its capture", async () => {
    const w = await wallets(ctx, "ana", "marko");
    await deposit(ctx, w.bank!, w.ana!, 1_000);
    const hold = (await pay(ctx, w.ana!, w.marko!, 300, { pending: true })).body;
    expect((await reverse(hold.id)).body.error.code).toBe("not_posted");

    const capture = (await call(ctx, "POST", `/v1/transactions/${hold.id}/capture`, {})).body;
    expect((await reverse(hold.id)).status).toBe(409);
    expect((await reverse(capture.id)).status).toBe(201);
    expect((await balance(ctx, w.ana!)).available).toBe(1_000);

    expect((await reverse("txn_missing")).status).toBe(404);
  });

  it("replays the stored result for a retried Idempotency-Key", async () => {
    const w = await wallets(ctx, "ana", "marko");
    await deposit(ctx, w.bank!, w.ana!, 1_000);
    const t = (await pay(ctx, w.ana!, w.marko!, 400)).body;
    const headers = { "idempotency-key": "reverse-0001" };
    const first = await reverse(t.id, {}, headers);
    const again = await reverse(t.id, {}, headers);
    expect(again.status).toBe(201);
    expect(again.headers["idempotent-replayed"]).toBe("true");
    expect(again.body.id).toBe(first.body.id);
  });
});
