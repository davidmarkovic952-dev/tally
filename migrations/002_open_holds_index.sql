-- GET /v1/accounts/:id/holds lists an account's open holds newest first.
CREATE INDEX transactions_open_holds ON transactions (hold_account_id, created_at DESC, id DESC) WHERE status = 'pending';
