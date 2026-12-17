-- Double-entry ledger.
--
-- Money is stored as BIGINT minor units (cents). Never floats.
-- Every transaction is a set of entries; per currency, debits must equal credits.
-- That rule is enforced by the database itself (see the deferred trigger at the
-- bottom), so no code path, script or manual INSERT can leave the books unbalanced.

CREATE TYPE normal_balance AS ENUM ('debit', 'credit');
CREATE TYPE entry_direction AS ENUM ('debit', 'credit');
CREATE TYPE txn_status AS ENUM ('posted', 'pending', 'captured', 'voided', 'expired');

CREATE TABLE api_keys (
    id          BIGSERIAL PRIMARY KEY,
    name        TEXT NOT NULL,
    key_hash    BYTEA NOT NULL UNIQUE,          -- SHA-256 of the key, never the key itself
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at  TIMESTAMPTZ
);

CREATE TABLE accounts (
    id              TEXT PRIMARY KEY,           -- acc_<random>
    name            TEXT NOT NULL,
    currency        CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    normal_balance  normal_balance NOT NULL,
    allow_negative  BOOLEAN NOT NULL DEFAULT false,
    -- Cached balances, updated in the same transaction as the entries.
    -- posted: settled money. pending_out: reserved by open holds.
    posted_balance  BIGINT NOT NULL DEFAULT 0,
    pending_out     BIGINT NOT NULL DEFAULT 0 CHECK (pending_out >= 0),
    version         BIGINT NOT NULL DEFAULT 0,
    metadata        JSONB NOT NULL DEFAULT '{}',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Last line of defence: even if the app check were skipped, a non-negative
    -- account can't end up spending money it doesn't have.
    CONSTRAINT available_not_negative CHECK (allow_negative OR posted_balance - pending_out >= 0)
);

CREATE TABLE transactions (
    id              TEXT PRIMARY KEY,           -- txn_<random>
    status          txn_status NOT NULL,
    description     TEXT,
    metadata        JSONB NOT NULL DEFAULT '{}',
    -- Holds (two-phase transfers): the planned debit/credit pair, the amount
    -- reserved and on which account, and when the reservation lapses.
    hold_debit_id   TEXT REFERENCES accounts(id),
    hold_credit_id  TEXT REFERENCES accounts(id),
    hold_account_id TEXT REFERENCES accounts(id),
    hold_amount     BIGINT CHECK (hold_amount > 0),
    hold_currency   CHAR(3),
    expires_at      TIMESTAMPTZ,
    -- A captured hold produces a new posted transaction that points back to it.
    parent_id       TEXT REFERENCES transactions(id),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    resolved_at     TIMESTAMPTZ,
    CONSTRAINT hold_fields CHECK (
        (status = 'posted' AND hold_amount IS NULL)
        OR (status <> 'posted' AND hold_amount IS NOT NULL AND hold_debit_id IS NOT NULL
            AND hold_credit_id IS NOT NULL AND hold_account_id IS NOT NULL AND expires_at IS NOT NULL)
    )
);
CREATE INDEX transactions_expiring ON transactions (expires_at) WHERE status = 'pending';
CREATE UNIQUE INDEX one_capture_per_hold ON transactions (parent_id) WHERE parent_id IS NOT NULL;

CREATE TABLE entries (
    id              BIGSERIAL PRIMARY KEY,
    transaction_id  TEXT NOT NULL REFERENCES transactions(id),
    account_id      TEXT NOT NULL REFERENCES accounts(id),
    direction       entry_direction NOT NULL,
    amount          BIGINT NOT NULL CHECK (amount > 0),
    currency        CHAR(3) NOT NULL,
    -- Only posted money gets entries; holds live on the account's pending_out.
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX entries_by_account ON entries (account_id, id);
CREATE INDEX entries_by_txn ON entries (transaction_id);

-- Entries are append-only. Corrections are new transactions, never edits.
CREATE FUNCTION entries_are_immutable() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'ledger entries are append-only';
END $$ LANGUAGE plpgsql;

CREATE TRIGGER entries_no_update BEFORE UPDATE OR DELETE ON entries
    FOR EACH ROW EXECUTE FUNCTION entries_are_immutable();

-- Debits = credits per currency, checked at COMMIT (deferred), once all entries
-- of the transaction exist.
CREATE FUNCTION check_transaction_balanced() RETURNS trigger AS $$
DECLARE
    bad RECORD;
BEGIN
    SELECT currency,
           SUM(CASE WHEN direction = 'debit' THEN amount ELSE 0 END)  AS debits,
           SUM(CASE WHEN direction = 'credit' THEN amount ELSE 0 END) AS credits
      INTO bad
      FROM entries
     WHERE transaction_id = NEW.transaction_id
     GROUP BY currency
    HAVING SUM(CASE WHEN direction = 'debit' THEN amount ELSE -amount END) <> 0
     LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION 'transaction % is unbalanced in %: debits %, credits %',
            NEW.transaction_id, bad.currency, bad.debits, bad.credits
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NULL;
END $$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER entries_balanced AFTER INSERT ON entries
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION check_transaction_balanced();

-- Idempotency: one stored response per (api key, idempotency key).
CREATE TABLE idempotency_keys (
    api_key_id      BIGINT NOT NULL REFERENCES api_keys(id),
    key             TEXT NOT NULL,
    request_hash    BYTEA NOT NULL,
    status_code     INT NOT NULL,
    response        JSONB NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (api_key_id, key)
);
CREATE INDEX idempotency_keys_age ON idempotency_keys (created_at);
