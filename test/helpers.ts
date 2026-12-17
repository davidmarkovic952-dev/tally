import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { createPool, migrate, type Db } from "../src/db.js";
import { newApiKey, sha256 } from "../src/ids.js";

export const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/tally_test";

export interface Ctx {
  db: Db;
  app: FastifyInstance;
  key: string;
}

export async function setup(): Promise<Ctx> {
  const db = createPool(DATABASE_URL);
  await migrate(db);
  await db.query("TRUNCATE entries, transactions, accounts, idempotency_keys, api_keys RESTART IDENTITY CASCADE");
  const key = newApiKey();
  await db.query("INSERT INTO api_keys (name, key_hash) VALUES ('test', $1)", [sha256(key)]);
  const app = await buildApp(db, { LOG_LEVEL: "silent", MAX_HOLD_SECONDS: 3600 });
  return { db, app, key };
}

export async function teardown(ctx: Ctx) {
  await ctx.app.close();
  await ctx.db.end();
}

export async function call(
  ctx: Ctx,
  method: "GET" | "POST",
  url: string,
  payload?: object,
  headers: Record<string, string> = {},
) {
  const res = await ctx.app.inject({
    method,
    url,
    payload,
    headers: { authorization: `Bearer ${ctx.key}`, ...headers },
  });
  return { status: res.statusCode, body: res.json(), headers: res.headers };
}

/** A small chart of accounts: a bank (debit-normal, money in the real world) and customer wallets (credit-normal, what we owe them). */
export async function wallets(ctx: Ctx, ...names: string[]) {
  const bank = (await call(ctx, "POST", "/v1/accounts", { name: "Bank", currency: "EUR", normal_balance: "debit", allow_negative: true })).body;
  const out: Record<string, string> = { bank: bank.id };
  for (const name of names) {
    out[name] = (await call(ctx, "POST", "/v1/accounts", { name, currency: "EUR", normal_balance: "credit" })).body.id;
  }
  return out;
}

/** Customer deposits money: the bank holds more, and we owe the customer more. */
export const deposit = (ctx: Ctx, bank: string, wallet: string, amount: number) =>
  call(ctx, "POST", "/v1/transfers", { debit_account_id: bank, credit_account_id: wallet, amount });

/** Wallet-to-wallet payment: debit (lower) the payer, credit (raise) the payee. */
export const pay = (ctx: Ctx, from: string, to: string, amount: number, extra: object = {}, headers = {}) =>
  call(ctx, "POST", "/v1/transfers", { debit_account_id: from, credit_account_id: to, amount, ...extra }, headers);

export const balance = async (ctx: Ctx, id: string) => (await call(ctx, "GET", `/v1/accounts/${id}`)).body.balance;
