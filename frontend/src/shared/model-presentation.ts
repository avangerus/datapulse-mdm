import { invoke } from "../platform/http";
import { readContext } from "../platform/session";
import type { ModelDefinition, ModelSummary, PublishedAttribute, PublishedModel } from "./api-types";
import { useApiQuery } from "./use-api";
import { loadCatalogue, useModels } from "./use-models";

// The published entity model is the single source of human-readable presentation semantics
// (S1 contract): domain/singular/plural labels, the title attribute, the ordered list projection
// and per-attribute labels. This module derives every model-driven label the UI shows. A legacy
// model without presentation gets an honest generic, mechanically humanised fallback — never a
// hard-coded business dictionary.

// Generic humanise fallback for an attribute name or JSON-pointer path ("/legalName"):
// camelCase / snake-case -> «Legal name». No business dictionary — purely mechanical.
export function humanizeAttribute(pathOrName: string): string {
  const name = pathOrName.startsWith("/") ? pathOrName.slice(1) : pathOrName;
  const spaced = name.replace(/([a-z0-9])([A-Z])/gu, "$1 $2").replace(/[_-]+/gu, " ").trim();
  return spaced === "" ? pathOrName : spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

// Legacy catalogue ids may carry an immutable technical version suffix. Keep the stable model
// stem visible to a human while preserving distinct stems (for example sodd, sodm and sodw).
export function humanizeModelIdentifier(modelId: string): string {
  const withoutTechnicalSuffix = modelId.replace(/-[0-9a-f]{8,}$/iu, "");
  return humanizeAttribute(withoutTechnicalSuffix);
}

// ---- Catalogue-level labels (from list-models presentation summaries) ---------------------------

export type DomainGroup = Readonly<{
  domain: string;
  label: string;
  models: readonly ModelSummary[];
}>;

export type ModelCatalog = Readonly<{
  ready: boolean;
  items: readonly ModelSummary[];
  /** Plural label of a model for pickers/lists, with a humanised legacy-id fallback. */
  modelLabel: (modelId: string) => string;
  /** Singular label of an entity type, with a humanised legacy-id fallback. */
  typeLabel: (entityType: string) => string;
  /** Plural label of an entity type, with a humanised legacy-id fallback. */
  typePlural: (entityType: string) => string;
  /** Domain label of an entity type/model, with a humanised legacy-code fallback. */
  domainLabel: (entityType: string) => string | undefined;
  /** Published models grouped by domain, groups and models ordered by label. */
  domainGroups: () => readonly DomainGroup[];
}>;

function findByType(items: readonly ModelSummary[], entityType: string): ModelSummary | undefined {
  return items.find((model) => model.entityType === entityType) ?? items.find((model) => model.modelId === entityType);
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

/** True when the catalogue summary carries the human name of the model itself. */
export function hasModelPresentation(model: ModelSummary | undefined): boolean {
  const presentation = model?.presentation;
  return presentation !== undefined
    && isNonBlankString(presentation.domainLabel)
    && isNonBlankString(presentation.singularLabel)
    && isNonBlankString(presentation.pluralLabel);
}

// Delivery administration can only safely let a human define a field projection when the
// published definition describes every selectable thing. This intentionally reads only published
// metadata: adding that metadata to a subsequent publication makes the model eligible without a
// parallel business dictionary or a subscription migration.
export function isHumanOperableModel(model: ModelDefinition): boolean {
  if (model.status !== "published") return false;
  const definition = model.definition;
  const presentation = definition["presentation"];
  const attributes = definition["attributes"];
  if (!isRecord(presentation) || !Array.isArray(attributes) || attributes.length === 0) return false;
  if (!isNonBlankString(presentation["domainLabel"])
    || !isNonBlankString(presentation["singularLabel"])
    || !isNonBlankString(presentation["pluralLabel"])
    || !isNonBlankString(presentation["titleAttribute"])
    || !Array.isArray(presentation["listAttributes"])
    || !presentation["listAttributes"].every(isNonBlankString)) return false;

  const namedAttributes = attributes.filter(isRecord);
  if (namedAttributes.length !== attributes.length
    || !namedAttributes.every((attribute) => isNonBlankString(attribute["name"]) && isNonBlankString(attribute["label"]))) return false;

  const names = new Set(namedAttributes.map((attribute) => attribute["name"] as string));
  return names.has(presentation["titleAttribute"])
    && presentation["listAttributes"].every((attribute) => names.has(attribute));
}

export function useModelCatalog(): ModelCatalog {
  const { state } = useModels();
  const items = state.kind === "ready" ? state.data.items : [];
  return {
    ready: state.kind === "ready",
    items,
    modelLabel: (modelId) => {
      const model = items.find((candidate) => candidate.modelId === modelId);
      return model?.presentation?.pluralLabel ?? humanizeModelIdentifier(modelId);
    },
    typeLabel: (entityType) => findByType(items, entityType)?.presentation?.singularLabel ?? humanizeModelIdentifier(entityType),
    typePlural: (entityType) => findByType(items, entityType)?.presentation?.pluralLabel ?? humanizeModelIdentifier(entityType),
    domainLabel: (entityType) => {
      const model = findByType(items, entityType);
      return model?.presentation?.domainLabel ?? (model?.domain === undefined ? undefined : humanizeAttribute(model.domain));
    },
    domainGroups: () => {
      const groups = new Map<string, { domain: string; label: string; models: ModelSummary[] }>();
      for (const model of items) {
        const domain = model.domain ?? "";
        const label = model.presentation?.domainLabel ?? (domain === "" ? "Прочие данные" : humanizeAttribute(domain));
        const existing = groups.get(domain);
        if (existing === undefined) {
          groups.set(domain, { domain, label, models: [model] });
        } else {
          existing.models.push(model);
        }
      }
      const collator = new Intl.Collator("ru");
      return Array.from(groups.values())
        .map((group) => ({
          ...group,
          models: [...group.models].sort((a, b) =>
            collator.compare(a.presentation?.pluralLabel ?? humanizeModelIdentifier(a.modelId), b.presentation?.pluralLabel ?? humanizeModelIdentifier(b.modelId)),
          ),
        }))
        .sort((a, b) => collator.compare(a.label, b.label));
    },
  };
}

// ---- Full-model presentation for one entity type (list columns, attribute labels, search) -------

export type ListColumn = Readonly<{ attribute: string; label: string }>;

export type EntityPresentation = Readonly<{
  /** True once the model lookup settled (found or honestly absent). */
  ready: boolean;
  singular: string;
  plural: string;
  domainLabel: string | undefined;
  titleAttribute: string | undefined;
  /** Header of the title column: label of the title attribute, generic «Название» for legacy. */
  titleLabel: string;
  /** Ordered business columns from presentation.listAttributes (empty for legacy models). */
  listColumns: readonly ListColumn[];
  /** Model label of an attribute name or JSON-pointer path, humanised fallback. */
  attributeLabel: (pathOrName: string) => string;
  /** Published-model attribute type; undefined is an honest fallback for unknown attributes/models. */
  attributeType: (pathOrName: string) => PublishedAttribute["type"] | undefined;
  /** Human names of the searchable attributes (search hint); empty for legacy models. */
  searchAttributeLabels: readonly string[];
}>;

function attributeLabelFrom(attributes: readonly PublishedAttribute[], pathOrName: string): string {
  const name = pathOrName.startsWith("/") ? pathOrName.slice(1) : pathOrName;
  const declared = attributes.find((attribute) => attribute.name === name);
  const label = declared?.label;
  return label !== undefined && label.trim() !== "" ? label : humanizeAttribute(name);
}

function attributeTypeFrom(attributes: readonly PublishedAttribute[], pathOrName: string): PublishedAttribute["type"] | undefined {
  const name = pathOrName.startsWith("/") ? pathOrName.slice(1) : pathOrName;
  return attributes.find((attribute) => attribute.name === name)?.type;
}

const EMPTY_PRESENTATION_BASE = {
  titleAttribute: undefined,
  titleLabel: "Название",
  listColumns: [] as readonly ListColumn[],
  searchAttributeLabels: [] as readonly string[],
};

export function useEntityPresentation(entityType: string): EntityPresentation {
  // Resolved through the shared catalogue loader, which walks every page. Asking the API directly
  // here returned only the FIRST page: on a 72-model tenant, 22 types fell outside it and this hook
  // silently produced the generic fallback — raw entity codes as headings, English attribute names
  // and no business columns — for a third of all master records, while the type selector next to it
  // showed them correctly. Two catalogue readers must not disagree about what the tenant has.
  const { state } = useApiQuery(async () => {
    if (entityType === "") return null;
    const page = await loadCatalogue();
    const summary = findByType(page.items, entityType);
    if (summary === undefined) return null;
    return invoke<PublishedModel>("getModel", readContext(), { params: { modelId: summary.modelId } });
  }, [entityType]);

  if (state.kind !== "ready" || state.data === null) {
    return {
      ready: state.kind === "ready",
      singular: humanizeModelIdentifier(entityType),
      plural: humanizeModelIdentifier(entityType),
      domainLabel: undefined,
      attributeLabel: humanizeAttribute,
      attributeType: () => undefined,
      ...EMPTY_PRESENTATION_BASE,
    };
  }

  const definition = state.data.definition;
  const attributes = definition.attributes ?? [];
  const presentation = definition.presentation;
  const attrLabel = (pathOrName: string) => attributeLabelFrom(attributes, pathOrName);
  const attrType = (pathOrName: string) => attributeTypeFrom(attributes, pathOrName);

  if (presentation === undefined) {
    // Legacy published model without presentation: honest generic fallback — humanised type and
    // domain codes, model attribute labels where declared, generic title column.
    return {
      ready: true,
      singular: humanizeModelIdentifier(entityType),
      plural: humanizeModelIdentifier(entityType),
      domainLabel: definition.domain === undefined ? undefined : humanizeAttribute(definition.domain),
      attributeLabel: attrLabel,
      attributeType: attrType,
      ...EMPTY_PRESENTATION_BASE,
    };
  }

  return {
    ready: true,
    singular: presentation.singularLabel,
    plural: presentation.pluralLabel,
    domainLabel: presentation.domainLabel,
    titleAttribute: presentation.titleAttribute,
    titleLabel: attrLabel(presentation.titleAttribute),
    listColumns: presentation.listAttributes.map((attribute) => ({ attribute, label: attrLabel(attribute) })),
    attributeLabel: attrLabel,
    attributeType: attrType,
    searchAttributeLabels: attributes
      .filter((attribute) => attribute.searchable === true || attribute.name === presentation.titleAttribute)
      .map((attribute) => attrLabel(attribute.name)),
  };
}
