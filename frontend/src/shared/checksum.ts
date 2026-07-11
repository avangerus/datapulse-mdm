// Client-side canonical-JSON SHA-256 checksum, byte-for-byte identical to the canonical()
// helper the backend accepts (see tools/e2e-phase1.mjs). Keys are sorted recursively and
// serialized without incidental whitespace, then hashed with the Web Crypto API.

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function checksumOf(payload: unknown): Promise<string> {
  return sha256Hex(canonicalJson(payload));
}
