import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { balance, call, type Ctx, deposit, pay, setup, teardown, wallets } from "./helpers.js";

let ctx: Ctx;
beforeEach(async () => {
  if (ctx) await teardown(ctx);
  ctx = await setup();
});
afterAll(() => teardown(ctx));

describe("accounts and transfers", () => {
  it("rejects requests without a valid API key", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/v1/reconciliation", headers: { authorization: "Bearer tly_nope" } });
    expect(res.statusCode).toBe(401);
  });

  it("moves money and keeps both sides of the books in step", async () => {
    const w = await wallets(ctx, "ana", "marko");
    expect((await deposit(ctx, w.bank!, w.ana!, 10_000)).status).toBe(201);
    const t = await pay(ctx, w.ana!, w.marko!, 2_500, { description: "dinner" });
    expect(t.status).toBe(201);
    expect(t.body.entries).toHaveLength(2);

    expect(await balance(ctx, w.ana!)).toEqual({ posted: 7_500, pending_out: 0, available: 7_500 });
    expect(await balance(ctx, w.marko!)).toEqual({ posted: 2_500, pending_out: 0, available: 2_500 });
    expect((await balance(ctx, w.bank!)).posted).toBe(10_000);
  });

  it("refuses to overdraw and writes nothing when it does", async () => {
    const w = await wallets(ctx, "ana", "marko");
    await deposit(ctx, w.bank!, w.ana!, 1_000);
    const res = await pay(ctx, w.ana!, w.marko!, 1_001);
    expect(res.status).toBe(422);
    expect(res.body.error).toMatchObject({ code: "insufficient_funds", available: 1_000, required: 1_001 });

    const { rows } = await ctx.db.query("SELECT count(*)::int AS n FROM transactions");
    expect(rows[0].n).toBe(1); // only the deposit
  });

  it("posts multi-leg transactions and rejects unbalanced ones", async () => {
    const w = await wallets(ctx, "buyer", "seller", "fees");
    await deposit(ctx, w.bank!, w.buyer!, 10_000);
    const split = await call(ctx, "POST", "/v1/transactions", {
      description: "order #1042",
      entries: [
        { account_id: w.buyer, direction: "debit", amount: 5_000 },
        { account_id: w.seller, direction: "credit", amount: 4_750 },
        { account_id: w.fees, direction: "credit", amount: 250 },
      ],
    });
    expect(split.status).toBe(201);
    expect((await balance(ctx, w.fees!)).posted).toBe(250);

    const bad = await call(ctx, "POST", "/v1/transactions", {
      entries: [
        { account_id: w.buyer, direction: "debit", amount: 100 },
        { account_id: w.seller, direction: "credit", amount: 99 },
      ],
    });
    expect(bad.status).toBe(422);
    expect(bad.body.error.code).toBe("unbalanced");
  });

  it("won't mix currencies in one transaction", async () => {
    const w = await wallets(ctx, "eur");
    const usd = (await call(ctx, "POST", "/v1/accounts", { name: "usd", currency: "USD", normal_balance: "credit", allow_negative: true })).body;
    const res = await pay(ctx, usd.id, w.eur!, 100);
    expect(res.status).toBe(422);
    expect(res.body.error).toMatchObject({ code: "currency_mismatch", debit_currency: "USD", credit_currency: "EUR" });

    const hold = await pay(ctx, usd.id, w.eur!, 100, { pending: true });
    expect(hold.status).toBe(422);
    expect(hold.body.error.code).toBe("currency_mismatch");

    const multi = await call(ctx, "POST", "/v1/transactions", {
      entries: [
        { account_id: usd.id, direction: "debit", amount: 100 },
        { account_id: w.eur, direction: "credit", amount: 100 },
      ],
    });
    expect(multi.status).toBe(422);
    expect(multi.body.error.code).toBe("unbalanced");

    const { rows } = await ctx.db.query("SELECT count(*)::int AS n FROM transactions");
    expect(rows[0].n).toBe(0);
  });

  it("refuses to move money from an account to itself", async () => {
    const w = await wallets(ctx, "ana");
    await deposit(ctx, w.bank!, w.ana!, 1_000);

    const transfer = await pay(ctx, w.ana!, w.ana!, 100);
    expect(transfer.status).toBe(422);
    expect(transfer.body.error.code).toBe("same_account");

    const multi = await call(ctx, "POST", "/v1/transactions", {
      entries: [
        { account_id: w.ana, direction: "debit", amount: 100 },
        { account_id: w.ana, direction: "credit", amount: 100 },
      ],
    });
    expect(multi.status).toBe(422);
    expect(multi.body.error.code).toBe("same_account");

    const { rows } = await ctx.db.query("SELECT count(*)::int AS n FROM entries WHERE account_id = $1", [w.ana]);
    expect(rows[0].n).toBe(1); // only the deposit
  });

  it("validates input", async () => {
    const res = await call(ctx, "POST", "/v1/transfers", { debit_account_id: "a", credit_account_id: "b", amount: 10.5 });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("invalid_request");
  });

  it("answers unknown routes with the usual error shape, after the key check", async () => {
    const res = await call(ctx, "GET", "/v1/acounts?limit=5");
    expect(res.status).toBe(404);
    expect(res.body.error).toEqual({ code: "route_not_found", message: "no route for GET /v1/acounts" });

    const wrongMethod = await call(ctx, "POST", "/v1/reconciliation", {});
    expect(wrongMethod.status).toBe(404);
    expect(wrongMethod.body.error.code).toBe("route_not_found");

    // Without a key, an unknown /v1 path is still a 401: route names aren't probed for free.
    const anon = await ctx.app.inject({ method: "GET", url: "/v1/acounts" });
    expect(anon.statusCode).toBe(401);
  });

  it("refuses a posting that would push a balance past the safe integer range", async () => {
    const w = await wallets(ctx, "ana");
    const max = Number.MAX_SAFE_INTEGER;
    expect((await deposit(ctx, w.bank!, w.ana!, max)).status).toBe(201);

    const res = await deposit(ctx, w.bank!, w.ana!, 1);
    expect(res.status).toBe(422);
    expect(res.body.error).toMatchObject({ code: "balance_out_of_range" });

    // Nothing was written, and the accounts can still be read.
    const account = await call(ctx, "GET", `/v1/accounts/${w.ana}`);
    expect(account.status).toBe(200);
    expect(account.body.balance).toEqual({ posted: max, pending_out: 0, available: max });
    expect((await call(ctx, "GET", "/v1/reconciliation")).body.ok).toBe(true);
  });

  it("refuses a hold that would push pending_out past the safe integer range", async () => {
    const w = await wallets(ctx, "marko");
    const overdraft = (
      await call(ctx, "POST", "/v1/accounts", { name: "Overdraft", currency: "EUR", normal_balance: "credit", allow_negative: true })
    ).body.id;
    const max = Number.MAX_SAFE_INTEGER;
    expect((await pay(ctx, overdraft, w.marko!, max, { pending: true })).status).toBe(201);

    const res = await pay(ctx, overdraft, w.marko!, 1, { pending: true });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("balance_out_of_range");
    expect((await call(ctx, "GET", `/v1/accounts/${overdraft}`)).body.balance).toEqual({
      posted: 0,
      pending_out: max,
      available: -max,
    });
  });
});

describe("the database enforces the rules too", () => {
  it("rejects unbalanced entries at COMMIT, whoever writes them", async () => {
    const w = await wallets(ctx, "ana");
    const c = await ctx.db.connect();
    try {
      await c.query("BEGIN");
      await c.query("INSERT INTO transactions (id, status) VALUES ('txn_manual', 'posted')");
      await c.query(
        "INSERT INTO entries (transaction_id, account_id, direction, amount, currency) VALUES ('txn_manual', $1, 'debit', 500, 'EUR')",
        [w.bank],
      );
      await expect(c.query("COMMIT")).rejects.toThrow(/unbalanced/);
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
  });

  it("keeps entries append-only", async () => {
    const w = await wallets(ctx, "ana");
    await deposit(ctx, w.bank!, w.ana!, 100);
    await expect(ctx.db.query("UPDATE entries SET amount = 1")).rejects.toThrow(/append-only/);
    await expect(ctx.db.query("DELETE FROM entries")).rejects.toThrow(/append-only/);
  });

  it("won't let a non-negative account go below zero even via raw SQL", async () => {
    const w = await wallets(ctx, "ana");
    await expect(ctx.db.query("UPDATE accounts SET posted_balance = -1 WHERE id = $1", [w.ana])).rejects.toThrow(
      /available_not_negative/,
    );
  });
});

describe("history and audit", () => {
  it("pages through entries with a stable cursor", async () => {
    const w = await wallets(ctx, "ana", "marko");
    await deposit(ctx, w.bank!, w.ana!, 1_000);
    for (let i = 1; i <= 5; i++) await pay(ctx, w.ana!, w.marko!, i);

    const first = await call(ctx, "GET", `/v1/accounts/${w.ana}/entries?limit=4`);
    expect(first.body.data.map((e: { amount: number }) => e.amount)).toEqual([5, 4, 3, 2]);
    const second = await call(ctx, "GET", `/v1/accounts/${w.ana}/entries?limit=4&cursor=${first.body.next_cursor}`);
    expect(second.body.data.map((e: { amount: number }) => e.amount)).toEqual([1, 1_000]);
    expect(second.body.next_cursor).toBeNull();
  });

  it("answers what the balance was at a past moment", async () => {
    const w = await wallets(ctx, "ana");
    await deposit(ctx, w.bank!, w.ana!, 300);
    const middle = new Date();
    await new Promise((r) => setTimeout(r, 20));
    await deposit(ctx, w.bank!, w.ana!, 200);

    const then = await call(ctx, "GET", `/v1/accounts/${w.ana}/balance?as_of=${middle.toISOString()}`);
    expect(then.body.posted).toBe(300);
    expect((await call(ctx, "GET", `/v1/accounts/${w.ana}/balance`)).body.posted).toBe(500);
  });

  it("reconciliation passes on clean books and catches a tampered balance", async () => {
    const w = await wallets(ctx, "ana", "marko");
    await deposit(ctx, w.bank!, w.ana!, 1_000);
    await pay(ctx, w.ana!, w.marko!, 400);
    expect((await call(ctx, "GET", "/v1/reconciliation")).body.ok).toBe(true);

    await ctx.db.query("UPDATE accounts SET posted_balance = posted_balance + 1 WHERE id = $1", [w.marko]);
    const report = (await call(ctx, "GET", "/v1/reconciliation")).body;
    expect(report.ok).toBe(false);
    expect(report.account_mismatches).toEqual([expect.objectContaining({ id: w.marko, cached: 401, computed: 400 })]);
  });
});
