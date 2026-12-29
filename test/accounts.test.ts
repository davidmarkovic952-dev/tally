import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, setup, teardown, type Ctx } from "./helpers.js";

let ctx: Ctx;
beforeAll(async () => {
  ctx = await setup();
});
afterAll(() => teardown(ctx));

const open = (name: string, currency = "EUR") =>
  call(ctx, "POST", "/v1/accounts", { name, currency, normal_balance: "credit" });

describe("listing accounts", () => {
  it("pages through every account once, newest first", async () => {
    const created: string[] = [];
    for (let i = 0; i < 7; i++) created.push((await open(`wallet-${i}`)).body.id);

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const res = await call(ctx, "GET", `/v1/accounts?limit=3${cursor ? `&cursor=${cursor}` : ""}`);
      expect(res.status).toBe(200);
      expect(res.body.data.length).toBeLessThanOrEqual(3);
      seen.push(...res.body.data.map((a: { id: string }) => a.id));
      cursor = res.body.next_cursor;
    } while (cursor);

    expect(seen).toEqual([...created].reverse());
  });

  it("does not repeat or skip accounts opened while paging", async () => {
    const first = await call(ctx, "GET", "/v1/accounts?limit=2");
    const late = (await open("opened-mid-page")).body.id;
    const second = await call(ctx, "GET", `/v1/accounts?limit=2&cursor=${first.body.next_cursor}`);
    const ids = [...first.body.data, ...second.body.data].map((a: { id: string }) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).not.toContain(late);
  });

  it("does not skip accounts opened within the same millisecond", async () => {
    // Postgres keeps microseconds; a cursor cut down to milliseconds would jump
    // over every account created later in the same millisecond as the page's last.
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push((await open(`same-ms-${i}`, "CHF")).body.id);
    await ctx.db.query(
      `UPDATE accounts SET created_at = '2030-01-01T00:00:00.000100Z'::timestamptz + (ord * interval '1 microsecond')
         FROM unnest($1::text[]) WITH ORDINALITY AS u(id, ord) WHERE accounts.id = u.id`,
      [ids],
    );

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const res = await call(ctx, "GET", `/v1/accounts?currency=CHF&limit=1${cursor ? `&cursor=${cursor}` : ""}`);
      expect(res.status).toBe(200);
      seen.push(...res.body.data.map((a: { id: string }) => a.id));
      cursor = res.body.next_cursor;
    } while (cursor);

    expect(seen).toEqual([...ids].reverse());
  });

  it("filters by currency and returns balances", async () => {
    await open("usd-1", "USD");
    await open("usd-2", "USD");
    const res = await call(ctx, "GET", "/v1/accounts?currency=USD");
    expect(res.body.data).toHaveLength(2);
    expect(res.body.data.every((a: { currency: string }) => a.currency === "USD")).toBe(true);
    expect(res.body.data[0].balance).toEqual({ posted: 0, pending_out: 0, available: 0 });
    expect(res.body.next_cursor).toBeNull();
  });

  it("rejects a forged cursor and a bad currency", async () => {
    expect((await call(ctx, "GET", "/v1/accounts?cursor=not-a-cursor")).status).toBe(400);
    expect((await call(ctx, "GET", "/v1/accounts?currency=eur")).status).toBe(400);
  });
});
