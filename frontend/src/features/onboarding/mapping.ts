import type { MappingRow } from "../../shared/api-types";
import { humanizeAttribute } from "../../shared/model-presentation";
import { applyTransform, type TransformId } from "./transforms";

// Sentinel target: the source column that carries the record's external identifier (the ingestion key).
// It is offered as an ordinary picker option, never typed by hand.
export const EXTERNAL_ID_TARGET = "__externalId__";
export const EXTERNAL_ID_LABEL = "Внешний ID (ключ записи)";

export type ModelAttribute = Readonly<{ name: string; type: string; required: boolean; label?: string }>;

export function modelAttributes(definition: Record<string, unknown>): readonly ModelAttribute[] {
  const attrs = definition["attributes"];
  if (!Array.isArray(attrs)) return [];
  return attrs
    .filter((attr): attr is Record<string, unknown> => attr !== null && typeof attr === "object")
    .map((attr) => ({
      name: typeof attr["name"] === "string" ? attr["name"] : "",
      type: typeof attr["type"] === "string" ? attr["type"] : "string",
      required: attr["required"] === true,
      ...(typeof attr["label"] === "string" && attr["label"].trim() !== "" ? { label: attr["label"] } : {}),
    }))
    .filter((attr) => attr.name !== "");
}

// The human name of a model attribute: the model's own label (S1 presentation contract) with a
// mechanical humanise fallback — no hard-coded business dictionary.
export function modelAttributeLabel(attributes: readonly ModelAttribute[], name: string): string {
  const declared = attributes.find((attribute) => attribute.name === name);
  return declared?.label ?? humanizeAttribute(name);
}

export function targetLabel(target: string | undefined, attributes: readonly ModelAttribute[]): string {
  if (target === undefined || target === "") return "—";
  if (target === EXTERNAL_ID_TARGET) return EXTERNAL_ID_LABEL;
  return modelAttributeLabel(attributes, target);
}

export type MappingValidation = Readonly<{ errors: readonly string[]; warnings: readonly string[] }>;

// Structural validation of the whole mapping (independent of any data row): required attributes mapped,
// no target used twice, an external id defined, transform/type compatibility. Errors block activation;
// warnings require an explicit confirmation.
export function validateMapping(
  rows: readonly MappingRow[],
  attributes: readonly ModelAttribute[],
): MappingValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  const active = rows.filter((row) => row.ignore !== true && row.targetAttribute !== undefined && row.targetAttribute !== "");

  const targets = active.map((row) => row.targetAttribute ?? "");
  const seen = new Set<string>();
  for (const target of targets) {
    if (seen.has(target)) errors.push(`Целевой атрибут «${targetLabel(target, attributes)}» сопоставлен дважды`);
    seen.add(target);
  }

  if (!targets.includes(EXTERNAL_ID_TARGET)) {
    errors.push("Не указан внешний ID (ключ записи): сопоставьте одну колонку с «Внешний ID»");
  }

  for (const attribute of attributes) {
    if (attribute.required && !targets.includes(attribute.name)) {
      errors.push(`Обязательный атрибут «${modelAttributeLabel(attributes, attribute.name)}» не сопоставлен`);
    }
  }

  const byName = new Map(attributes.map((attribute) => [attribute.name, attribute]));
  for (const row of active) {
    const target = row.targetAttribute ?? "";
    if (target === EXTERNAL_ID_TARGET) continue;
    const attribute = byName.get(target);
    if (attribute === undefined) continue;
    const transform = (row.transform ?? "none") as TransformId;
    const numericLike = attribute.type === "number" || attribute.type === "integer";
    const dateLike = attribute.type === "date" || attribute.type === "datetime";
    if (numericLike && transform !== "number") {
      warnings.push(`«${modelAttributeLabel(attributes, target)}» ожидает число — выберите преобразование «Число»`);
    }
    if (dateLike && transform !== "date") {
      warnings.push(`«${modelAttributeLabel(attributes, target)}» ожидает дату — выберите преобразование «Дата»`);
    }
  }

  return { errors, warnings };
}

export type PreviewStatus = "ready" | "warning" | "rejected";

export type PreviewRecord = Readonly<{
  externalId: string;
  payload: Record<string, unknown>;
  fieldErrors: readonly Readonly<{ field: string; message: string }>[];
  status: PreviewStatus;
}>;

// Apply the mapping to one source row, producing the canonical record the pipeline would receive plus a
// ready/warning/rejected verdict. Pure and side-effect free — this is exactly what the dry run shows and
// what the real load sends; the dry run simply never posts it.
export function buildRecord(
  values: Record<string, string>,
  rows: readonly MappingRow[],
  attributes: readonly ModelAttribute[],
): PreviewRecord {
  const payload: Record<string, unknown> = {};
  const fieldErrors: { field: string; message: string }[] = [];
  let externalId = "";

  for (const row of rows) {
    if (row.ignore === true) continue;
    const target = row.targetAttribute;
    if (target === undefined || target === "") continue;
    const raw = values[row.sourceColumn] ?? "";
    const result = applyTransform((row.transform ?? "none") as TransformId, raw, row.params);
    if (result.error !== undefined) {
      fieldErrors.push({ field: targetLabel(target, attributes), message: result.error });
      continue;
    }
    if (target === EXTERNAL_ID_TARGET) {
      externalId = result.value === null || result.value === undefined ? "" : String(result.value);
    } else {
      payload[target] = result.value;
    }
  }

  const missingRequired = attributes
    .filter((attribute) => attribute.required)
    .filter((attribute) => payload[attribute.name] === undefined || payload[attribute.name] === null || payload[attribute.name] === "");

  let status: PreviewStatus = "ready";
  if (fieldErrors.length > 0 || externalId === "" || missingRequired.length > 0) {
    status = "rejected";
    for (const attribute of missingRequired) {
      fieldErrors.push({ field: modelAttributeLabel(attributes, attribute.name), message: "обязательное значение пустое" });
    }
    if (externalId === "") fieldErrors.push({ field: EXTERNAL_ID_LABEL, message: "пустой ключ записи" });
  }

  return { externalId, payload, fieldErrors, status };
}
