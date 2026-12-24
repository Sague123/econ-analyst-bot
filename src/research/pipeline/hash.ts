import { createHash } from "node:crypto";

/** JSON с упорядоченными ключами: один и тот же объект даёт одну и ту же строку. */
export function canonicalJson(v: unknown): string {
  return JSON.stringify(v, (_key, x: unknown) =>
    x !== null && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)))
      : x,
  );
}

export const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
