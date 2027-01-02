import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { expireHolds } from "../src/ledger.js";
import { balance, call, type Ctx, deposit, pay, setup, teardown, wallets } from "./helpers.js";

let ctx: Ctx;
beforeEach(async () => {
  if (ctx) await teardown(ctx);
  ctx = await setup();
});
afterAll(() => teardown(ctx));

const hold = (from: string, to: string, amount: number, hold_seconds?: number) =>
  pay(ctx, from, to, amount, { pending: true, hold_seconds });

describe("holds (authorize now, capture later)", () => {
  it("rejects hold_seconds on a transfer that is not a hold", async () => {
    const w = await wallets(ctx, "guest", "hotel");
    await deposit(ctx, w.bank!, w.guest!, 1_000);
    const res = await pay(ctx, w.guest!, w.hotel!, 600, { hold_seconds: 60 });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("invalid_request");
    expect(await balance(ctx, w.guest!)).toEqual({ posted: 1_000, pending_out: 0, available: 1_000 });
  });

  it("rejects a hold longer than MAX_HOLD_SECONDS instead of shortening it", async () => {
    const w = await wallets(ctx, "guest", "hotel");
    await deposit(ctx, w.bank!, w.guest!, 1_000);
    const res = await hold(w.guest!, w.hotel!, 600, 3601);
    expect(res.status).toBe(422);
    expect(res.body.error).toMatchObject({ code: "hold_too_long", max_hold_seconds: 3600 });
    expect(await balance(ctx, w.guest!)).toEqual({ posted: 1_000, pending_out: 0, available: 1_000 });

    const ok = await hold(w.guest!, w.hotel!, 600, 3600);
    expect(ok.status).toBe(201);
    const ms = Date.parse(ok.body.hold.expires_at) - Date.parse(ok.body.created_at);
    expect(Math.round(ms / 1000)).toBe(3600);
  });

  it("reserves money without moving it", async () => {
    const w = await wallets(ctx, "guest", "hotel");
    await deposit(ctx, w.bank!, w.guest!, 1_000);
    const h = await hold(w.guest!, w.hotel!, 600);
    expect(h.status).toBe(201);
    expect(h.body).toMatchObject({ status: "pending", entries: [], hold: { amount: 600, reserved_on: w.guest } });

    expect(await balance(ctx, w.guest!)).toEqual({ posted: 1_000, pending_out: 600, available: 400 });
    expect((await pay(ctx, w.guest!, w.hotel!, 500)).body.error.code).toBe("insufficient_funds");
    expect((await hold(w.guest!, w.hotel!, 401)).status).toBe(422);
  });

  it("captures part of a hold and releases the rest", async () => {
    const w = await wallets(ctx, "guest", "hotel");
    await deposit(ctx, w.bank!, w.guest!, 1_000);
    const h = await hold(w.guest!, w.hotel!, 600);

    const cap = await call(ctx, "POST", `/v1/transactions/${h.body.id}/capture`, { amount: 450 });
    expect(cap.status).toBe(201);
    expect(cap.body).toMatchObject({ status: "posted", parent_id: h.body.id });

    expect(await balance(ctx, w.guest!)).toEqual({ posted: 550, pending_out: 0, available: 550 });
    expect((await balance(ctx, w.hotel!)).posted).toBe(450);
    expect((await call(ctx, "GET", `/v1/transactions/${h.body.id}`)).body.status).toBe("captured");

    const again = await call(ctx, "POST", `/v1/transactions/${h.body.id}/capture`, {});
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("hold_captured");
  });

  it("the capture keeps the hold's description and metadata", async () => {
    const w = await wallets(ctx, "guest", "hotel");
    await deposit(ctx, w.bank!, w.guest!, 1_000);
    const h = await pay(ctx, w.guest!, w.hotel!, 600, {
      pending: true,
      description: "room 204",
      metadata: { booking: "BK-1042" },
    });

    const cap = await call(ctx, "POST", `/v1/transactions/${h.body.id}/capture`, { amount: 500 });
    expect(cap.status).toBe(201);
    expect(cap.body).toMatchObject({ description: "room 204", metadata: { booking: "BK-1042" } });
    expect((await call(ctx, "GET", `/v1/transactions/${cap.body.id}`)).body.metadata).toEqual({ booking: "BK-1042" });
  });

  it("won't capture more than was held", async () => {
    const w = await wallets(ctx, "guest", "hotel");
    await deposit(ctx, w.bank!, w.guest!, 1_000);
    const h = await hold(w.guest!, w.hotel!, 300);
    const res = await call(ctx, "POST", `/v1/transactions/${h.body.id}/capture`, { amount: 301 });
    expect(res.body.error.code).toBe("capture_exceeds_hold");
    expect((await balance(ctx, w.guest!)).pending_out).toBe(300);
  });

  it("void gives the money back", async () => {
    const w = await wallets(ctx, "guest", "hotel");
    await deposit(ctx, w.bank!, w.guest!, 1_000);
    const h = await hold(w.guest!, w.hotel!, 600);
    expect((await call(ctx, "POST", `/v1/transactions/${h.body.id}/void`)).body.status).toBe("voided");
    expect(await balance(ctx, w.guest!)).toEqual({ posted: 1_000, pending_out: 0, available: 1_000 });
  });

  it("expired holds are released by the sweeper and can't be captured", async () => {
    const w = await wallets(ctx, "guest", "hotel");
    await deposit(ctx, w.bank!, w.guest!, 1_000);
    const a = await hold(w.guest!, w.hotel!, 200, 60);
    const b = await hold(w.guest!, w.hotel!, 300, 60);
    await ctx.db.query("UPDATE transactions SET expires_at = now() - interval '1 second' WHERE id = ANY($1)", [[a.body.id, b.body.id]]);

    // Capture races the sweeper: it must notice the expiry itself.
    const late = await call(ctx, "POST", `/v1/transactions/${a.body.id}/capture`, {});
    expect(late.body.error.code).toBe("hold_expired");

    expect(await expireHolds(ctx.db)).toBe(1); // only b was still pending
    expect(await balance(ctx, w.guest!)).toEqual({ posted: 1_000, pending_out: 0, available: 1_000 });
    expect((await call(ctx, "GET", `/v1/transactions/${b.body.id}`)).body.status).toBe("expired");
  });

  it("a retried capture with the same Idempotency-Key replays the first result", async () => {
    const w = await wallets(ctx, "guest", "hotel");
    await deposit(ctx, w.bank!, w.guest!, 1_000);
    const h = await hold(w.guest!, w.hotel!, 600);
    const url = `/v1/transactions/${h.body.id}/capture`;
    const headers = { "idempotency-key": "capture-hold-0001" };

    const first = await call(ctx, "POST", url, { amount: 450 }, headers);
    expect(first.status).toBe(201);
    const retry = await call(ctx, "POST", url, { amount: 450 }, headers);
    expect(retry.status).toBe(201);
    expect(retry.headers["idempotent-replayed"]).toBe("true");
    expect(retry.body.id).toBe(first.body.id);

    expect((await balance(ctx, w.hotel!)).posted).toBe(450);
    expect((await call(ctx, "POST", url, { amount: 100 }, headers)).body.error.code).toBe("idempotency_key_reused");
    // Without a key a second capture is still refused.
    expect((await call(ctx, "POST", url, {})).body.error.code).toBe("hold_captured");
  });

  it("a retried void with the same Idempotency-Key replays the first result", async () => {
    const w = await wallets(ctx, "guest", "hotel");
    await deposit(ctx, w.bank!, w.guest!, 1_000);
    const h = await hold(w.guest!, w.hotel!, 600);
    const url = `/v1/transactions/${h.body.id}/void`;
    const headers = { "idempotency-key": "void-hold-0001" };

    expect((await call(ctx, "POST", url, undefined, headers)).body.status).toBe("voided");
    const retry = await call(ctx, "POST", url, undefined, headers);
    expect(retry.status).toBe(200);
    expect(retry.headers["idempotent-replayed"]).toBe("true");
    expect(retry.body.status).toBe("voided");
    expect(await balance(ctx, w.guest!)).toEqual({ posted: 1_000, pending_out: 0, available: 1_000 });
  });

  it("capture and void racing on the same hold: exactly one wins, every time", async () => {
    const w = await wallets(ctx, "guest", "hotel");
    await deposit(ctx, w.bank!, w.guest!, 100_000);

    for (let round = 0; round < 20; round++) {
      const h = await hold(w.guest!, w.hotel!, 100);
      const [capture, voided] = await Promise.all([
        call(ctx, "POST", `/v1/transactions/${h.body.id}/capture`, {}),
        call(ctx, "POST", `/v1/transactions/${h.body.id}/void`),
      ]);
      const winners = [capture.status === 201, voided.status === 200].filter(Boolean);
      expect(winners).toHaveLength(1);
    }
    expect((await balance(ctx, w.guest!)).pending_out).toBe(0);
    expect((await call(ctx, "GET", "/v1/reconciliation")).body.ok).toBe(true);
  });

  it("lists the open holds that make up an account's pending_out", async () => {
    const w = await wallets(ctx, "guest", "hotel");
    await deposit(ctx, w.bank!, w.guest!, 1_000);
    const a = await hold(w.guest!, w.hotel!, 100);
    const b = await hold(w.guest!, w.hotel!, 200);
    const c = await hold(w.guest!, w.hotel!, 300);
    const d = await hold(w.guest!, w.hotel!, 50);
    await call(ctx, "POST", `/v1/transactions/${b.body.id}/void`);
    await call(ctx, "POST", `/v1/transactions/${d.body.id}/capture`, {});
    // Past its expiry but not swept yet: it still reserves money, so it is listed.
    await ctx.db.query("UPDATE transactions SET expires_at = now() - interval '1 second' WHERE id = $1", [a.body.id]);

    const seen: { id: string; hold: { amount: number } }[] = [];
    let cursor: string | null = null;
    do {
      const res = await call(ctx, "GET", `/v1/accounts/${w.guest}/holds?limit=1${cursor ? `&cursor=${cursor}` : ""}`);
      expect(res.status).toBe(200);
      seen.push(...res.body.data);
      cursor = res.body.next_cursor;
    } while (cursor);

    expect(seen.map((h) => h.id)).toEqual([c.body.id, a.body.id]);
    expect(seen[0]).toMatchObject({ status: "pending", entries: [], hold: { amount: 300, reserved_on: w.guest, currency: "EUR" } });
    const total = seen.reduce((sum, h) => sum + h.hold.amount, 0);
    expect(total).toBe((await balance(ctx, w.guest!)).pending_out);

    // The receiving side reserves nothing.
    expect((await call(ctx, "GET", `/v1/accounts/${w.hotel}/holds`)).body).toEqual({ data: [], next_cursor: null });

    await expireHolds(ctx.db);
    const after = await call(ctx, "GET", `/v1/accounts/${w.guest}/holds`);
    expect(after.body.data.map((h: { id: string }) => h.id)).toEqual([c.body.id]);
  });

  it("answers 404 for an unknown account and 400 for a forged cursor", async () => {
    const w = await wallets(ctx, "guest");
    expect((await call(ctx, "GET", "/v1/accounts/acc_missing/holds")).body.error.code).toBe("not_found");
    const bad = await call(ctx, "GET", `/v1/accounts/${w.guest}/holds?cursor=not-a-cursor`);
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("bad_cursor");
  });
});
