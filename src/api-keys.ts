import type { Db } from "./db.js";
import { sha256 } from "./ids.js";

/**
 * Revokes API keys, given either the key itself (tly_...) or the name it was
 * created with. A name revokes every active key that carries it. Returns how many
 * keys were revoked; a key that is already revoked is left as it was.
 */
export async function revokeApiKeys(db: Db, ref: string): Promise<number> {
  const { rowCount } = ref.startsWith("tly_")
    ? await db.query("UPDATE api_keys SET revoked_at = now() WHERE key_hash = $1 AND revoked_at IS NULL", [sha256(ref)])
    : await db.query("UPDATE api_keys SET revoked_at = now() WHERE name = $1 AND revoked_at IS NULL", [ref]);
  return rowCount ?? 0;
}
