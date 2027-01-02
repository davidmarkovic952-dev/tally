import type { Db, Tx } from "./db.js";
import { inTx } from "./db.js";
import { LedgerError, notFound } from "./errors.js";
import { newId } from "./ids.js";

export type Side = "debit" | "credit";

export interface Account {
  id: string;
  name: string;
  currency: string;
  normal_balance: Side;
  allow_negative: boolean;
  posted_balance: number;
  pending_out: number;
  version: number;
  metadata: Record<string, unknown>;
  created_at: Date;
}

export interface Leg {
  account_id: string;
  direction: Side;
  amount: number;
}

/**
 * How an entry moves an account's balance. A debit raises a debit-normal account
 * (cash, receivables) and lowers a credit-normal one (customer wallets, revenue).
 */
export const delta = (account: Pick<Account, "normal_balance">, direction: Side, amount: number) =>
  direction === account.normal_balance ? amount : -amount;

export const available = (a: Pick<Account, "posted_balance" | "pending_out">) => a.posted_balance - a.pending_out;

export function serializeAccount(a: Account) {
  return {
    id: a.id,
    name: a.name,
    currency: a.currency.trim(),
    normal_balance: a.normal_balance,
    allow_negative: a.allow_negative,
    balance: { posted: a.posted_balance, pending_out: a.pending_out, available: available(a) },
    version: a.version,
    metadata: a.metadata,
    created_at: a.created_at,
  };
}

// ---------------------------------------------------------------- accounts

export async function createAccount(
  db: Db | Tx,
  input: { name: string; currency: string; normal_balance: Side; allow_negative?: boolean; metadata?: object },
): Promise<Account> {
  const { rows } = await db.query<Account>(
    `INSERT INTO accounts (id, name, currency, normal_balance, allow_negative, metadata)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [newId("acc"), input.name, input.currency, input.normal_balance, input.allow_negative ?? false, input.metadata ?? {}],
  );
  return rows[0]!;
}

export async function getAccount(db: Db | Tx, id: string): Promise<Account> {
  const { rows } = await db.query<Account>("SELECT * FROM accounts WHERE id = $1", [id]);
  if (!rows[0]) throw notFound("account");
  return rows[0];
}

/**
 * Locks the accounts for the rest of the transaction.
 *
 * The ORDER BY is the important part. If one request transfers A -> B while
 * another transfers B -> A and each locks "its" source first, they wait on each
 * other forever and Postgres kills one with a deadlock error. Locking in one
 * global order (by id) means every request queues the same way, so that cycle
 * can't form. test/concurrency.test.ts runs both directions in parallel.
 */
async function lockAccounts(tx: Tx, ids: string[]): Promise<Map<string, Account>> {
  const unique = [...new Set(ids)];
  const { rows } = await tx.query<Account>(
    "SELECT * FROM accounts WHERE id = ANY($1) ORDER BY id FOR UPDATE",
    [unique],
  );
  if (rows.length !== unique.length) {
    const found = new Set(rows.map((r) => r.id));
    throw new LedgerError(404, "not_found", `account ${unique.find((id) => !found.has(id))} not found`);
  }
  return new Map(rows.map((r) => [r.id, r]));
}

// ---------------------------------------------------------------- posting

/**
 * BIGINT columns are read back as JS numbers and refused outside the safe
 * integer range (see db.ts). Each amount is bounded on the way in, but a balance
 * is a running sum: without this check enough large postings would fail with a
 * 500, or for pending_out be stored and leave an account nobody can read.
 */
function assertInRange(account: Account, change: number, posted: number, pendingOut: number) {
  if (![change, posted, pendingOut, posted - pendingOut].every(Number.isSafeInteger)) {
    throw new LedgerError(
      422,
      "balance_out_of_range",
      `account ${account.id} balance would leave the supported range of +/-${Number.MAX_SAFE_INTEGER}`,
      { account_id: account.id },
    );
  }
}

function assertBalanced(legs: Leg[], accounts: Map<string, Account>) {
  const perCurrency = new Map<string, number>();
  for (const leg of legs) {
    const currency = accounts.get(leg.account_id)!.currency;
    const signed = leg.direction === "debit" ? leg.amount : -leg.amount;
    perCurrency.set(currency, (perCurrency.get(currency) ?? 0) + signed);
  }
  for (const [currency, sum] of perCurrency) {
    if (sum !== 0) {
      throw new LedgerError(422, "unbalanced", `debits and credits differ by ${Math.abs(sum)} in ${currency.trim()}`);
    }
  }
}

/**
 * Writes entries and moves the cached balances, inside the caller's transaction
 * and with the accounts already locked. Rejects anything that would take a
 * non-negative account below zero available.
 */
async function postLegs(tx: Tx, txnId: string, legs: Leg[], accounts: Map<string, Account>) {
  assertBalanced(legs, accounts);

  const changes = new Map<string, number>();
  for (const leg of legs) {
    const account = accounts.get(leg.account_id)!;
    changes.set(account.id, (changes.get(account.id) ?? 0) + delta(account, leg.direction, leg.amount));
  }

  for (const [id, change] of changes) {
    const account = accounts.get(id)!;
    assertInRange(account, change, account.posted_balance + change, account.pending_out);
    if (change < 0 && !account.allow_negative && available(account) + change < 0) {
      throw new LedgerError(422, "insufficient_funds", `account ${id} has ${available(account)} available, needs ${-change}`, {
        account_id: id,
        available: available(account),
        required: -change,
      });
    }
  }

  for (const [id, change] of changes) {
    if (change === 0) continue;
    const { rows } = await tx.query<Account>(
      "UPDATE accounts SET posted_balance = posted_balance + $2, version = version + 1 WHERE id = $1 RETURNING *",
      [id, change],
    );
    accounts.set(id, rows[0]!);
  }

  await tx.query(
    `INSERT INTO entries (transaction_id, account_id, direction, amount, currency)
     SELECT $1, a.account_id, a.direction::entry_direction, a.amount, acc.currency
       FROM unnest($2::text[], $3::text[], $4::bigint[]) AS a(account_id, direction, amount)
       JOIN accounts acc ON acc.id = a.account_id`,
    [txnId, legs.map((l) => l.account_id), legs.map((l) => l.direction), legs.map((l) => l.amount)],
  );
}

// ---------------------------------------------------------------- transactions

export interface NewTransaction {
  entries: Leg[];
  description?: string;
  metadata?: object;
}

/** A posted, multi-leg transaction. */
export async function createTransaction(tx: Tx, input: NewTransaction) {
  if (input.entries.length < 2) throw new LedgerError(422, "too_few_entries", "a transaction needs at least two entries");
  // Debiting and crediting the same account balances on paper but moves no money,
  // and would leave noise entries in its history. Transfers already refuse this.
  if (new Set(input.entries.map((e) => e.account_id)).size < 2) {
    throw new LedgerError(422, "same_account", "a transaction must involve at least two different accounts");
  }
  const accounts = await lockAccounts(tx, input.entries.map((e) => e.account_id));
  return postTransaction(tx, input, accounts);
}

/** Records a posted transaction whose accounts the caller has already locked. */
async function postTransaction(tx: Tx, input: NewTransaction, accounts: Map<string, Account>) {
  const id = newId("txn");
  await tx.query("INSERT INTO transactions (id, status, description, metadata) VALUES ($1, 'posted', $2, $3)", [
    id,
    input.description ?? null,
    input.metadata ?? {},
  ]);
  await postLegs(tx, id, input.entries, accounts);
  return getTransaction(tx, id);
}

export interface NewTransfer {
  debit_account_id: string;
  credit_account_id: string;
  amount: number;
  description?: string;
  metadata?: object;
  /** Two-phase: reserve now, capture or void later. */
  pending?: boolean;
  hold_seconds?: number;
}

/** A transfer is a two-leg transaction, or a hold when `pending` is set. */
export async function createTransfer(tx: Tx, input: NewTransfer, maxHoldSeconds: number) {
  if (input.debit_account_id === input.credit_account_id) {
    throw new LedgerError(422, "same_account", "debit and credit account must differ");
  }
  const legs: Leg[] = [
    { account_id: input.debit_account_id, direction: "debit", amount: input.amount },
    { account_id: input.credit_account_id, direction: "credit", amount: input.amount },
  ];
  const accounts = await lockAccounts(tx, [input.debit_account_id, input.credit_account_id]);
  // A transfer moves one amount between two accounts, so it can only balance in a
  // single currency. Say so plainly instead of reporting it as "unbalanced".
  const from = accounts.get(input.debit_account_id)!;
  const to = accounts.get(input.credit_account_id)!;
  if (from.currency !== to.currency) {
    throw new LedgerError(
      422,
      "currency_mismatch",
      `account ${from.id} is in ${from.currency.trim()} but account ${to.id} is in ${to.currency.trim()}`,
      { debit_currency: from.currency.trim(), credit_currency: to.currency.trim() },
    );
  }
  if (!input.pending) return postTransaction(tx, { ...input, entries: legs }, accounts);

  // Quietly shortening the hold would let it expire before the client expects,
  // and a capture planned for day 10 would then fail with hold_expired.
  if (input.hold_seconds !== undefined && input.hold_seconds > maxHoldSeconds) {
    throw new LedgerError(422, "hold_too_long", `hold_seconds can be at most ${maxHoldSeconds}`, {
      max_hold_seconds: maxHoldSeconds,
    });
  }

  assertBalanced(legs, accounts);

  // The money is reserved on the side whose balance goes down.
  const outflows = legs.filter((l) => delta(accounts.get(l.account_id)!, l.direction, l.amount) < 0);
  if (outflows.length !== 1) {
    throw new LedgerError(422, "unsupported_hold", "a hold must reduce exactly one of the two accounts");
  }
  const reserved = accounts.get(outflows[0]!.account_id)!;
  if (!reserved.allow_negative && available(reserved) < input.amount) {
    throw new LedgerError(422, "insufficient_funds", `account ${reserved.id} has ${available(reserved)} available, needs ${input.amount}`, {
      account_id: reserved.id,
      available: available(reserved),
      required: input.amount,
    });
  }

  assertInRange(reserved, input.amount, reserved.posted_balance, reserved.pending_out + input.amount);

  const holdSeconds = input.hold_seconds ?? maxHoldSeconds;
  const id = newId("txn");
  await tx.query(
    "UPDATE accounts SET pending_out = pending_out + $2, version = version + 1 WHERE id = $1",
    [reserved.id, input.amount],
  );
  await tx.query(
    `INSERT INTO transactions (id, status, description, metadata, hold_debit_id, hold_credit_id,
                               hold_account_id, hold_amount, hold_currency, expires_at)
     VALUES ($1, 'pending', $2, $3, $4, $5, $6, $7, $8, now() + make_interval(secs => $9))`,
    [
      id,
      input.description ?? null,
      input.metadata ?? {},
      input.debit_account_id,
      input.credit_account_id,
      reserved.id,
      input.amount,
      reserved.currency,
      holdSeconds,
    ],
  );
  return getTransaction(tx, id);
}

interface HoldRow {
  id: string;
  status: string;
  hold_debit_id: string;
  hold_credit_id: string;
  hold_account_id: string;
  hold_amount: number;
  expired: boolean;
}

/** Gives the reserved money back to the account. Caller holds the row lock. */
async function releaseHold(tx: Tx, hold: HoldRow, status: "captured" | "voided" | "expired") {
  await tx.query("UPDATE accounts SET pending_out = pending_out - $2, version = version + 1 WHERE id = $1", [
    hold.hold_account_id,
    hold.hold_amount,
  ]);
  await tx.query("UPDATE transactions SET status = $2, resolved_at = now() WHERE id = $1", [hold.id, status]);
}

/**
 * Locks the hold row first, then (inside capture) its accounts. The expiry
 * sweeper takes locks in the same order, so capture, void and expiry racing on
 * one hold serialize cleanly and exactly one of them wins.
 */
async function lockHold(tx: Tx, id: string): Promise<HoldRow> {
  const { rows } = await tx.query<HoldRow>(
    `SELECT id, status, hold_debit_id, hold_credit_id, hold_account_id, hold_amount,
            expires_at <= now() AS expired
       FROM transactions WHERE id = $1 FOR UPDATE`,
    [id],
  );
  const hold = rows[0];
  if (!hold) throw notFound("transaction");
  if (hold.status === "posted") throw new LedgerError(409, "not_a_hold", "transaction is not a hold");
  if (hold.status !== "pending") throw new LedgerError(409, `hold_${hold.status}`, `hold is already ${hold.status}`);
  return hold;
}

/**
 * Releases a hold that is past its expiry but not swept yet, in its own
 * transaction. Capture calls this first so that an expired hold is given back
 * right away and the 409 that follows is not rolled back with it.
 */
export async function releaseIfExpired(db: Db, id: string) {
  await inTx(db, async (tx) => {
    const { rows } = await tx.query<HoldRow>(
      `SELECT id, status, hold_debit_id, hold_credit_id, hold_account_id, hold_amount, true AS expired
         FROM transactions
        WHERE id = $1 AND status = 'pending' AND expires_at <= now()
        FOR UPDATE`,
      [id],
    );
    if (rows[0]) await releaseHold(tx, rows[0], "expired");
  });
}

/**
 * Settles a hold, fully or partially, inside the caller's transaction. Returns
 * the new posted transaction. An expired hold is never captured.
 */
export async function captureHold(tx: Tx, id: string, amount?: number) {
  const hold = await lockHold(tx, id);
  if (hold.expired) throw new LedgerError(409, "hold_expired", "hold expired before it was captured");
  const capture = amount ?? hold.hold_amount;
  if (capture > hold.hold_amount) {
    throw new LedgerError(422, "capture_exceeds_hold", `can capture at most ${hold.hold_amount}`);
  }
  const accounts = await lockAccounts(tx, [hold.hold_debit_id, hold.hold_credit_id]);
  await releaseHold(tx, hold, "captured");
  const reserved = accounts.get(hold.hold_account_id)!;
  accounts.set(reserved.id, { ...reserved, pending_out: reserved.pending_out - hold.hold_amount });

  // The capture is the transaction that actually moves the money, so it keeps the
  // hold's description and metadata (an order id, a booking reference). Without
  // them a client looking at the posted entries can't tell what they were for.
  const childId = newId("txn");
  await tx.query(
    `INSERT INTO transactions (id, status, description, metadata, parent_id)
     SELECT $1, 'posted', description, metadata, id FROM transactions WHERE id = $2`,
    [childId, id],
  );
  await postLegs(
    tx,
    childId,
    [
      { account_id: hold.hold_debit_id, direction: "debit", amount: capture },
      { account_id: hold.hold_credit_id, direction: "credit", amount: capture },
    ],
    accounts,
  );
  return getTransaction(tx, childId);
}

/** Releases a hold inside the caller's transaction. A hold already past its expiry is marked expired, not voided. */
export async function voidHold(tx: Tx, id: string) {
  const hold = await lockHold(tx, id);
  await releaseHold(tx, hold, hold.expired ? "expired" : "voided");
  return getTransaction(tx, id);
}

/**
 * Releases holds past their expiry. SKIP LOCKED lets several instances sweep at
 * once without stepping on each other or on a capture in progress.
 */
export async function expireHolds(db: Db, batch = 100): Promise<number> {
  let total = 0;
  for (;;) {
    const count = await inTx(db, async (tx) => {
      const { rows } = await tx.query<HoldRow>(
        `SELECT id, status, hold_debit_id, hold_credit_id, hold_account_id, hold_amount, true AS expired
           FROM transactions
          WHERE status = 'pending' AND expires_at <= now()
          ORDER BY expires_at
          LIMIT $1
          FOR UPDATE SKIP LOCKED`,
        [batch],
      );
      for (const hold of rows) await releaseHold(tx, hold, "expired");
      return rows.length;
    });
    total += count;
    if (count < batch) return total;
  }
}

/**
 * Books the mirror image of a posted transaction: every entry flipped, linked to
 * the original through parent_id. Entries are never edited, so this is how a
 * mistaken posting gets undone.
 *
 * The original row is locked first, then its accounts, the same order capture
 * uses. Two reversals racing on one transaction serialize on that row lock and
 * the second sees the first and gets a 409; the unique index on parent_id backs
 * that up. The usual funds check applies: if the receiving account has already
 * spent the money, the reversal fails with insufficient_funds.
 */
export async function reverseTransaction(tx: Tx, id: string, input: { description?: string; metadata?: object } = {}) {
  const { rows } = await tx.query<{ id: string; status: string; description: string | null }>(
    "SELECT id, status, description FROM transactions WHERE id = $1 FOR UPDATE",
    [id],
  );
  const original = rows[0];
  if (!original) throw notFound("transaction");
  if (original.status !== "posted") {
    throw new LedgerError(409, "not_posted", `only posted transactions can be reversed, this one is ${original.status}`);
  }
  const existing = await tx.query<{ id: string }>("SELECT id FROM transactions WHERE parent_id = $1", [id]);
  if (existing.rows[0]) {
    throw new LedgerError(409, "already_reversed", `transaction was already reversed by ${existing.rows[0].id}`, {
      reversal_id: existing.rows[0].id,
    });
  }

  const entries = await tx.query<Leg>(
    "SELECT account_id, direction::text AS direction, amount FROM entries WHERE transaction_id = $1 ORDER BY id",
    [id],
  );
  const legs: Leg[] = entries.rows.map((e) => ({
    account_id: e.account_id,
    direction: e.direction === "debit" ? "credit" : "debit",
    amount: e.amount,
  }));
  const accounts = await lockAccounts(tx, legs.map((l) => l.account_id));

  const reversalId = newId("txn");
  await tx.query("INSERT INTO transactions (id, status, description, metadata, parent_id) VALUES ($1, 'posted', $2, $3, $4)", [
    reversalId,
    input.description ?? `reversal of ${id}`,
    input.metadata ?? {},
    id,
  ]);
  await postLegs(tx, reversalId, legs, accounts);
  return getTransaction(tx, reversalId);
}

// ---------------------------------------------------------------- reads

export async function getTransaction(db: Db | Tx, id: string) {
  const { rows } = await db.query<TransactionRow>("SELECT * FROM transactions WHERE id = $1", [id]);
  const t = rows[0];
  if (!t) throw notFound("transaction");
  const entries = await db.query<EntryRow>(
    "SELECT id, account_id, direction, amount, currency FROM entries WHERE transaction_id = $1 ORDER BY id",
    [id],
  );
  return serializeTransaction(t, entries.rows);
}

interface TransactionRow {
  id: string;
  status: string;
  description: string | null;
  metadata: Record<string, unknown>;
  parent_id: string | null;
  hold_debit_id: string | null;
  hold_credit_id: string | null;
  hold_account_id: string | null;
  hold_amount: number | null;
  hold_currency: string | null;
  expires_at: Date | null;
  created_at: Date;
  resolved_at: Date | null;
}

interface EntryRow {
  id: number;
  account_id: string;
  direction: Side;
  amount: number;
  currency: string;
}

function serializeTransaction(t: TransactionRow, entries: EntryRow[]) {
  return {
    id: t.id,
    status: t.status,
    description: t.description,
    metadata: t.metadata,
    parent_id: t.parent_id,
    hold:
      t.status === "posted"
        ? null
        : {
            debit_account_id: t.hold_debit_id,
            credit_account_id: t.hold_credit_id,
            reserved_on: t.hold_account_id,
            amount: t.hold_amount,
            currency: t.hold_currency?.trim(),
            expires_at: t.expires_at,
          },
    entries: entries.map((e) => ({ ...e, currency: e.currency.trim() })),
    created_at: t.created_at,
    resolved_at: t.resolved_at,
  };
}

/** Newest first, keyset-paginated on the entry id (stable even while new entries arrive). */
export async function listEntries(db: Db, accountId: string, limit: number, cursor?: string) {
  await getAccount(db, accountId);
  const before = cursor ? Number(Buffer.from(cursor, "base64url").toString()) : null;
  if (cursor && !Number.isSafeInteger(before)) throw new LedgerError(400, "bad_cursor", "invalid cursor");
  const { rows } = await db.query(
    `SELECT e.id, e.transaction_id, e.direction, e.amount, e.currency, e.created_at
       FROM entries e
      WHERE e.account_id = $1 AND ($2::bigint IS NULL OR e.id < $2)
      ORDER BY e.id DESC
      LIMIT $3`,
    [accountId, before, limit + 1],
  );
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    data: page.map((e) => ({ ...e, currency: e.currency.trim() })),
    next_cursor: rows.length > limit && last ? Buffer.from(String(last.id)).toString("base64url") : null,
  };
}

/** The posted balance at a point in time, recomputed from entries. */
export async function balanceAsOf(db: Db, accountId: string, asOf: Date) {
  const account = await getAccount(db, accountId);
  const { rows } = await db.query<{ balance: number }>(
    `SELECT COALESCE(SUM(CASE WHEN direction::text = $3 THEN amount ELSE -amount END), 0)::bigint AS balance
       FROM entries WHERE account_id = $1 AND created_at <= $2`,
    [accountId, asOf, account.normal_balance],
  );
  return { account_id: accountId, as_of: asOf, posted: rows[0]!.balance };
}

/**
 * All accounts, newest first, optionally only one currency. Keyset-paginated on
 * (created_at, id) so a page never skips or repeats an account, even while new
 * ones are being opened.
 */
export async function listAccounts(db: Db, limit: number, opts: { cursor?: string; currency?: string } = {}) {
  const after = decodeTimeCursor(opts.cursor);
  // created_at goes into the cursor as text from Postgres, not via a JS Date:
  // Date stops at milliseconds, and a truncated cursor would skip every account
  // opened later in the same millisecond as the last one on the page.
  const { rows } = await db.query<Account & { cursor_ts: string }>(
    `SELECT *, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
       FROM accounts
      WHERE ($1::char(3) IS NULL OR currency = $1)
        AND ($2::timestamptz IS NULL OR (created_at, id) < ($2, $3))
      ORDER BY created_at DESC, id DESC
      LIMIT $4`,
    [opts.currency ?? null, after?.t ?? null, after?.id ?? null, limit + 1],
  );
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    data: page.map(serializeAccount),
    next_cursor: rows.length > limit && last ? encodeTimeCursor(last.cursor_ts, last.id) : null,
  };
}

/**
 * Cursor for lists ordered by (created_at, id), newest first. The timestamp is
 * kept as text from Postgres with microseconds (see listAccounts).
 */
function decodeTimeCursor(cursor?: string): { t: string; id: string } | null {
  if (!cursor) return null;
  try {
    const [t, id] = JSON.parse(Buffer.from(cursor, "base64url").toString());
    if (typeof t !== "string" || typeof id !== "string" || Number.isNaN(Date.parse(t))) throw new Error();
    return { t, id };
  } catch {
    throw new LedgerError(400, "bad_cursor", "invalid cursor");
  }
}

const encodeTimeCursor = (t: string, id: string) => Buffer.from(JSON.stringify([t, id])).toString("base64url");

/**
 * The open holds that make up an account's pending_out, newest first. A hold
 * past its expiry that the sweeper hasn't released yet is still listed: until it
 * is released it still reserves money, and the amounts here should add up to
 * pending_out.
 */
export async function listHolds(db: Db, accountId: string, limit: number, cursor?: string) {
  await getAccount(db, accountId);
  const after = decodeTimeCursor(cursor);
  const { rows } = await db.query<TransactionRow & { cursor_ts: string }>(
    `SELECT *, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
       FROM transactions
      WHERE hold_account_id = $1 AND status = 'pending'
        AND ($2::timestamptz IS NULL OR (created_at, id) < ($2, $3))
      ORDER BY created_at DESC, id DESC
      LIMIT $4`,
    [accountId, after?.t ?? null, after?.id ?? null, limit + 1],
  );
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    data: page.map(({ cursor_ts: _, ...t }) => serializeTransaction(t, [])),
    next_cursor: rows.length > limit && last ? encodeTimeCursor(last.cursor_ts, last.id) : null,
  };
}

/**
 * Recomputes everything from scratch and compares it with the cached numbers:
 * each account's posted balance against its entries, each pending_out against
 * its open holds, and debits against credits for every currency.
 */
export async function reconcile(db: Db) {
  const accounts = await db.query(
    `SELECT a.id, a.posted_balance AS cached,
            COALESCE(e.sum, 0)::bigint AS computed,
            a.pending_out AS cached_pending,
            COALESCE(h.sum, 0)::bigint AS computed_pending
       FROM accounts a
       LEFT JOIN LATERAL (
            SELECT SUM(CASE WHEN direction::text = a.normal_balance::text THEN amount ELSE -amount END) AS sum
              FROM entries WHERE account_id = a.id) e ON true
       LEFT JOIN LATERAL (
            SELECT SUM(hold_amount) AS sum
              FROM transactions WHERE hold_account_id = a.id AND status = 'pending') h ON true
      WHERE a.posted_balance <> COALESCE(e.sum, 0) OR a.pending_out <> COALESCE(h.sum, 0)`,
  );
  const currencies = await db.query(
    `SELECT currency,
            SUM(CASE WHEN direction = 'debit' THEN amount ELSE 0 END)::bigint AS debits,
            SUM(CASE WHEN direction = 'credit' THEN amount ELSE 0 END)::bigint AS credits
       FROM entries GROUP BY currency ORDER BY currency`,
  );
  const { rows: count } = await db.query<{ n: number }>("SELECT COUNT(*)::bigint AS n FROM accounts");
  const unbalanced = currencies.rows.filter((c) => c.debits !== c.credits);
  return {
    ok: accounts.rows.length === 0 && unbalanced.length === 0,
    accounts_checked: count[0]!.n,
    account_mismatches: accounts.rows,
    currencies: currencies.rows.map((c) => ({ ...c, currency: c.currency.trim(), balanced: c.debits === c.credits })),
  };
}
