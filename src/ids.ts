import { createHash, randomBytes } from "node:crypto";

const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** Random base62 string. Rejection sampling keeps every character equally likely. */
function base62(length: number): string {
  let out = "";
  while (out.length < length) {
    for (const byte of randomBytes(length * 2)) {
      if (byte < 248) out += ALPHABET[byte % 62];
      if (out.length === length) break;
    }
  }
  return out;
}

export const newId = (prefix: "acc" | "txn") => `${prefix}_${base62(20)}`;
export const newApiKey = () => `tly_${base62(40)}`;
export const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest();
