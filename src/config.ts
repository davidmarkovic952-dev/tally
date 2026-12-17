import { z } from "zod";

const schema = z.object({
  DATABASE_URL: z.string().url(),
  PORT: z.coerce.number().int().default(3000),
  HOST: z.string().default("0.0.0.0"),
  LOG_LEVEL: z.string().default("info"),
  // How often the sweeper looks for holds past their expiry.
  EXPIRE_EVERY_MS: z.coerce.number().int().positive().default(5_000),
  // Holds can't be parked forever.
  MAX_HOLD_SECONDS: z.coerce.number().int().positive().default(7 * 24 * 3600),
  IDEMPOTENCY_TTL_HOURS: z.coerce.number().int().positive().default(24),
});

export type Config = z.infer<typeof schema>;
export const loadConfig = (env = process.env): Config => schema.parse(env);
