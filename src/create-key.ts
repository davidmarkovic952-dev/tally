// Usage: npm run create-key -- "my service"
// Prints a new API key once. Only its SHA-256 is stored.
import { loadConfig } from "./config.js";
import { createPool, migrate } from "./db.js";
import { newApiKey, sha256 } from "./ids.js";

const name = process.argv[2] ?? "default";
const db = createPool(loadConfig().DATABASE_URL);
await migrate(db);
const key = newApiKey();
await db.query("INSERT INTO api_keys (name, key_hash) VALUES ($1, $2)", [name, sha256(key)]);
await db.end();
console.log(`API key for "${name}" (shown once, store it now):\n${key}`);
