# Tally

[![CI](https://github.com/davidmarkovic952-dev/tally/actions/workflows/ci.yml/badge.svg)](https://github.com/davidmarkovic952-dev/tally/actions/workflows/ci.yml)

A double-entry ledger API. The part of a payments or wallet product that answers
"how much money does this account have, and how did it get there", and has to stay
right when 50 requests hit the same account at once.

Built with TypeScript, Fastify and PostgreSQL. No ORM: the interesting work happens
in SQL, and I wanted to see every lock.

![Tally](docs/tally.png)

## Why I built it

After [HookRelay](https://github.com/davidmarkovic952-dev/hookrelay) (delivering
webhooks reliably) I wanted something where a bug costs money instead of a retry.
Ledgers are a good test of that. The rules are simple to say and easy to break:

- money is never created or destroyed, only moved (debits = credits)
- an account can't spend what it doesn't have, even under concurrent requests
- history is never edited, only appended to
- a retried request must not charge twice

Every one of those is enforced in code **and** again in the database, and each has a
test that fails if you remove the protection. I checked that by removing them.

## What it does

- **Accounts** with a currency and a normal balance (debit for things like a bank
  account, credit for things like customer wallets), optional overdraft.
- **Transfers** and **multi-leg transactions** (e.g. buyer pays 50.00, seller gets
  47.50, platform fee 2.50, posted atomically).
- **Reversals**: undo a posted transaction by booking its mirror image, once.
- **Holds**: reserve money now, capture all or part of it later, or void it. Like a
  hotel or a card authorization. Holds expire on their own.
- **Idempotency keys** on every write, safe under concurrent retries.
- **History**: entries per account with cursor pagination, and the balance at any
  past moment (`?as_of=`).
- **Reconciliation**: recomputes every balance from raw entries and compares it with
  the cached numbers.
- API keys stored only as SHA-256, never logged, and revocable.

## Quick start

```bash
docker compose up --build
# in another terminal: create an API key (printed once)
docker compose exec api node dist/create-key.js my-app
```

Locally without Docker (Node 22 + Postgres):

```bash
npm install
cp .env.example .env            # point DATABASE_URL at your Postgres
npm run create-key -- my-app    # prints tly_...
npm run dev
```

To take a key out of service (it gets 401 from the next request on):

```bash
npm run revoke-key -- tly_...       # one key
npm run revoke-key -- my-app        # every active key created with that name
# with Docker: docker compose exec api node dist/revoke-key.js my-app
```

```bash
KEY=tly_...
# a bank account (debit-normal, may go negative: it mirrors real money coming in)
curl -s localhost:3000/v1/accounts -H "authorization: Bearer $KEY" -H "content-type: application/json" \
  -d '{"name":"Bank","currency":"EUR","normal_balance":"debit","allow_negative":true}'
# a customer wallet (credit-normal: it's money we owe the customer)
curl -s localhost:3000/v1/accounts -H "authorization: Bearer $KEY" -H "content-type: application/json" \
  -d '{"name":"Ana","currency":"EUR","normal_balance":"credit"}'
# Ana tops up 50.00 (amounts are integer cents)
curl -s localhost:3000/v1/transfers -H "authorization: Bearer $KEY" -H "content-type: application/json" \
  -H "idempotency-key: topup-ana-0001" \
  -d '{"debit_account_id":"acc_BANK","credit_account_id":"acc_ANA","amount":5000}'
```

## API

All `/v1` routes need `Authorization: Bearer <key>`. Writes accept an
`Idempotency-Key` header. Errors look like `{"error":{"code":"insufficient_funds","message":"...","available":1000,"required":1001}}`,
including 404 `route_not_found` for a path or method that does not exist.

| Method | Path | |
|---|---|---|
| POST | `/v1/accounts` | `{name, currency, normal_balance, allow_negative?, metadata?}` |
| GET | `/v1/accounts` | `?limit=&cursor=&currency=EUR`, newest first, with balances |
| GET | `/v1/accounts/:id` | balances: posted, pending_out, available |
| GET | `/v1/accounts/:id/entries` | `?limit=&cursor=`, newest first |
| GET | `/v1/accounts/:id/holds` | `?limit=&cursor=`, open holds reserved on the account, newest first; their amounts add up to `pending_out` |
| GET | `/v1/accounts/:id/balance` | `?as_of=2026-12-01T00:00:00Z` for a past balance |
| POST | `/v1/transfers` | `{debit_account_id, credit_account_id, amount}`; add `pending: true, hold_seconds` for a hold (422 `hold_too_long` above `MAX_HOLD_SECONDS`); 422 `currency_mismatch` if the two accounts use different currencies |
| POST | `/v1/transactions` | multi-leg: `{entries: [{account_id, direction, amount}, ...]}`; 422 `same_account` if every entry is on one account |
| GET | `/v1/transactions/:id` | with its entries |
| POST | `/v1/transactions/:id/capture` | `{amount?}` partial or full; 409 if already captured, voided or expired; accepts `Idempotency-Key` |
| POST | `/v1/transactions/:id/void` | release a hold; accepts `Idempotency-Key` |
| POST | `/v1/transactions/:id/reverse` | `{description?, metadata?}` books the mirror entries, linked by `parent_id`; 409 `already_reversed` or `not_posted`, 422 `insufficient_funds` if the money was spent |
| GET | `/v1/reconciliation` | recompute and compare everything |
| GET | `/health` | |

## How it stays correct

### Debits = credits, enforced by Postgres

The app checks it before writing, but the real guarantee is a deferred constraint
trigger on `entries` (`migrations/001_ledger.sql`). It runs at `COMMIT`, after all
entries of a transaction exist, and rejects the commit if any currency doesn't
balance. A bug, a script or someone in `psql` can't leave the books unbalanced.
Entries also have a trigger that rejects `UPDATE` and `DELETE`: corrections are new
transactions.

### No overspending under concurrency

Posting a transfer locks the involved accounts with `SELECT ... FOR UPDATE`, checks
the available balance, writes the entries and updates the cached balance, all in one
transaction. A test fires 50 payments of 1.00 at an account holding 10.00: exactly
10 succeed, 40 get `422 insufficient_funds`.

Behind that there's a `CHECK (allow_negative OR posted_balance - pending_out >= 0)`
on the account row. When I removed `FOR UPDATE` to see what happens, the same test
gave **19 HTTP 500s**: the check constraint still stopped the money from going
negative, but users got errors instead of a clean answer. The lock is what turns it
into a proper 422; the constraint is what saves you if the lock is ever wrong.

### No deadlocks

If request 1 moves A→B and request 2 moves B→A, and each locks its source account
first, they wait on each other and Postgres kills one. Tally always locks accounts
in the same order (`ORDER BY id`), so that cycle can't form. The test runs 100
transfers each way at the same time; all 200 succeed. With the locks taken in
request order instead, Postgres logged **187 "deadlock detected" errors** in one run
and the test timed out.

### Idempotency that holds up under retries

The stored response is keyed by (API key, Idempotency-Key) together with a hash of
the request. The same key with a different body is rejected (`idempotency_key_reused`).
Business errors are stored too, like Stripe does: if a payment failed for
insufficient funds, retrying the same key returns the same 422 instead of suddenly
succeeding after a top-up.

The tricky part is two identical requests arriving at the same moment: both see no
stored response and both run. An advisory lock on the key makes the second one wait
and then replay the first one's response. Without the lock, the test sending the
same key 10 times at once got **9 HTTP 500s** (the primary key stopped the double
charge, but the client couldn't tell what happened). With it: 1 execution, 9
replays, header `idempotent-replayed: true`.

### Holds

A hold doesn't create entries. It increases `pending_out` on the account being
debited, so `available = posted - pending_out` drops while `posted` stays put.
Capture, void and the expiry sweeper all lock the hold row first and the accounts
second, in that order everywhere. A test races capture against void 20 times on
fresh holds and checks that exactly one wins each round. Capture also re-checks the
expiry itself, so a hold that expired a second ago can't be captured just because the
sweeper hasn't run yet. The sweeper uses `FOR UPDATE SKIP LOCKED`, so several
instances can run it at once.

### Reconciliation

`GET /v1/reconciliation` recomputes each account's balance from its entries and each
`pending_out` from open holds, and checks debits = credits per currency. A test
changes one cached balance with raw SQL and checks that it's reported.

## Tests

```bash
DATABASE_URL=postgres://postgres:postgres@localhost:5432/tally_test npm test
```

48 tests against a real Postgres, no mocks: transfers, multi-leg, validation, the
database-level guarantees, pagination, past balances, reconciliation, the three
concurrency cases above, the hold lifecycle including races and expiry, and
reversals including a race between two of them, and API key revocation. They run
in CI on every push.

## Layout

```
migrations/001_ledger.sql   schema, constraints, balance + append-only triggers
migrations/002_*.sql        later schema changes (indexes)
src/ledger.ts               posting, locking, holds, reads, reconciliation
src/idempotency.ts          Idempotency-Key handling
src/app.ts                  routes, auth, validation (zod)
src/server.ts               boot, migrations, expiry sweeper, graceful shutdown
src/create-key.ts           issue an API key; src/revoke-key.ts revokes one
test/                       ledger, concurrency, holds, reversals, api keys
```

## What I'd add next

- Optimistic concurrency per account (`If-Match: version`) for clients that want it
- An outbox table so other services can subscribe to postings
- Partitioning `entries` by month once it gets big

## License

MIT
