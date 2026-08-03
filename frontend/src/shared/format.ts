import type { PublishedAttribute } from "./api-types";

export function formatDateTime(value: string | undefined): string {
  if (value === undefined || value === "") return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("ru-RU");
}

type AttributeType = PublishedAttribute["type"];
const SUMMARY_COUNT_CAP = 1_000;

function boundedCount(value: unknown): number | undefined {
  try {
    if (Array.isArray(value)) return Math.min(value.length, SUMMARY_COUNT_CAP + 1);
    if (value !== null && typeof value === "object") {
      let count = 0;
      for (const key in value) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
        count += 1;
        if (count > SUMMARY_COUNT_CAP) return count;
      }
      return count;
    }
  } catch {
    // A malformed or hostile value must never make a steward screen fail to render.
  }
  return undefined;
}

function structuredSummary(value: unknown, type: Extract<AttributeType, "object" | "collection" | "reference">): string {
  if (type === "reference") return "Связанная запись · представление не настроено";
  const count = boundedCount(value);
  const countLabel = count === undefined ? undefined : count > SUMMARY_COUNT_CAP ? `${SUMMARY_COUNT_CAP}+` : String(count);
  if (type === "collection") return countLabel === undefined ? "Список · представление не настроено" : `Список · ${countLabel} элементов`;
  return countLabel === undefined ? "Составное значение · представление не настроено" : `Составное значение · ${countLabel} полей`;
}

// Primary stewardship UI must never serialize structured values. The declared published-model type
// wins when it is available; the runtime fallback keeps legacy/unknown models safe without
// pretending that a runtime shape is an editable schema.
export function formatValue(value: unknown, declaredType?: AttributeType): string {
  if (value === null || value === undefined) return "—";
  if (declaredType === "object" || declaredType === "collection" || declaredType === "reference") {
    return structuredSummary(value, declaredType);
  }
  if (typeof value === "string") return value === "" ? "—" : value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return structuredSummary(value, "collection");
  if (typeof value === "object") return structuredSummary(value, "object");
  return String(value);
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
