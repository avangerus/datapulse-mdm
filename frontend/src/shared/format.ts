export function formatDateTime(value: string | undefined): string {
  if (value === undefined || value === "") return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("ru-RU");
}

export function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string") return value === "" ? "—" : value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

export function formatPercent(value: number | undefined): string {
  if (value === undefined) return "—";
  return `${Math.round(value * 100)}%`;
}

// Match score is a weighted sum on a 0..100+ scale (autoMatchAt is typically 100), NOT a 0..1
// fraction — so it is shown as a rounded integer, never through formatPercent.
export function formatScore(value: number | undefined): string {
  if (value === undefined) return "—";
  return String(Math.round(value));
}

export function shortId(value: string): string {
  return value.length > 8 ? `${value.slice(0, 8)}…` : value;
}

export function looksLikeUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value.trim());
}

// An actor id from the API is a raw subject (often a UUID) with no display-name resolution available.
// Show a human-readable value only when it is not itself a UUID; otherwise defer to «Технические сведения».
export function humanActor(value: string | undefined): string {
  if (value === undefined || value.trim() === "") return "—";
  return looksLikeUuid(value) ? "—" : value;
}
