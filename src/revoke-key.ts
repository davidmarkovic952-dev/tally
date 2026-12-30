// Usage: npm run revoke-key -- tly_...       (one key)
//        npm run revoke-key -- "my service"  (every active key with that name)
// Revoked keys get 401 on the next request.
import { revokeApiKeys } from "./api-keys.js";
import { loadConfig } from "./config.js";
import { createPool, migrate } from "./db.js";

const ref = process.argv[2];
if (!ref) {
  console.error('usage: npm run revoke-key -- <tly_... key | key name>');
  process.exit(1);
}
const db = createPool(loadConfig().DATABASE_URL);
await migrate(db);
const count = await revokeApiKeys(db, ref);
await db.end();
if (count === 0) {
  console.error("no active key matched");
  process.exit(1);
}
console.log(`revoked ${count} key${count === 1 ? "" : "s"}`);
