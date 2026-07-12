// The fixed catalogue of basic transforms offered in the mapping editor. This is intentionally NOT an
// expression editor or embedded scripting: each transform is a named, bounded operation the steward
// picks from a <select>. Every transform returns either a canonical value or a per-field error.

export type TransformId =
  | "none"
  | "trim"
  | "lower"
  | "upper"
  | "number"
  | "date"
  | "phone"
  | "email"
  | "default";

export type TransformResult = Readonly<{ value: unknown; error?: string }>;

export type TransformSpec = Readonly<{
  id: TransformId;
  label: string;
  // Canonical output type, used for compatibility checks against the target attribute.
  outputType: "string" | "number" | "date" | "boolean";
  needsFormat?: boolean;
  needsDefault?: boolean;
}>;

export const TRANSFORMS: readonly TransformSpec[] = [
  { id: "none", label: "Без преобразования", outputType: "string" },
  { id: "trim", label: "Убрать пробелы по краям", outputType: "string" },
  { id: "lower", label: "В нижний регистр", outputType: "string" },
  { id: "upper", label: "В верхний регистр", outputType: "string" },
  { id: "number", label: "Число", outputType: "number" },
  { id: "date", label: "Дата (выбрать формат)", outputType: "date", needsFormat: true },
  { id: "phone", label: "Нормализовать телефон", outputType: "string" },
  { id: "email", label: "Нормализовать email", outputType: "string" },
  { id: "default", label: "Значение по умолчанию, если пусто", outputType: "string", needsDefault: true },
];

export const DATE_FORMATS: readonly Readonly<{ id: string; label: string }>[] = [
  { id: "iso", label: "ГГГГ-ММ-ДД" },
  { id: "dmy-dot", label: "ДД.ММ.ГГГГ" },
  { id: "dmy-slash", label: "ДД/ММ/ГГГГ" },
  { id: "mdy-slash", label: "ММ/ДД/ГГГГ" },
];

function toIsoDate(raw: string, format: string): string | undefined {
  const value = raw.trim();
  const parts = value.split(/[.\/-]/u).map((part) => part.trim());
  const pad = (n: string) => (n.length === 1 ? `0${n}` : n);
  const iso = (y: string, m: string, d: string) =>
    /^\d{4}$/u.test(y) && +m >= 1 && +m <= 12 && +d >= 1 && +d <= 31 ? `${y}-${pad(m)}-${pad(d)}` : undefined;
  switch (format) {
    case "iso": {
      const match = /^(\d{4})-(\d{2})-(\d{2})/u.exec(value);
      return match ? iso(match[1] ?? "", match[2] ?? "", match[3] ?? "") : undefined;
    }
    case "dmy-dot":
    case "dmy-slash":
      return parts.length === 3 ? iso(parts[2] ?? "", parts[1] ?? "", parts[0] ?? "") : undefined;
    case "mdy-slash":
      return parts.length === 3 ? iso(parts[2] ?? "", parts[0] ?? "", parts[1] ?? "") : undefined;
    default:
      return undefined;
  }
}

export function applyTransform(id: TransformId, raw: string, params?: Record<string, unknown>): TransformResult {
  const value = raw ?? "";
  switch (id) {
    case "none":
      return { value };
    case "trim":
      return { value: value.trim() };
    case "lower":
      return { value: value.trim().toLowerCase() };
    case "upper":
      return { value: value.trim().toUpperCase() };
    case "number": {
      const normalized = value.trim().replace(/\s/gu, "").replace(",", ".");
      if (normalized === "") return { value: null };
      const num = Number(normalized);
      return Number.isNaN(num) ? { value, error: "не число" } : { value: num };
    }
    case "date": {
      if (value.trim() === "") return { value: null };
      const format = typeof params?.["format"] === "string" ? (params["format"] as string) : "iso";
      const iso = toIsoDate(value, format);
      return iso === undefined ? { value, error: "не дата в выбранном формате" } : { value: iso };
    }
    case "phone": {
      const digits = value.replace(/[^\d+]/gu, "");
      const normalized = digits.startsWith("+") ? `+${digits.slice(1).replace(/\D/gu, "")}` : digits;
      return normalized.replace(/\D/gu, "").length < 6 ? { value, error: "похоже на неполный телефон" } : { value: normalized };
    }
    case "email": {
      const normalized = value.trim().toLowerCase();
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(normalized) ? { value: normalized } : { value, error: "не email" };
    }
    case "default": {
      const fallback = typeof params?.["default"] === "string" ? (params["default"] as string) : "";
      return { value: value.trim() === "" ? fallback : value };
    }
    default:
      return { value };
  }
}

export function transformLabel(id: TransformId | undefined): string {
  return TRANSFORMS.find((transform) => transform.id === (id ?? "none"))?.label ?? "Без преобразования";
}
