// P2-I5 — deterministic generator of the scaled multi-domain corpus SHAPE (models + records).
//
// Pure functions only: the same seed always produces byte-identical model definitions and record
// payloads, so a fixture can be rebuilt for UAT-1 (and for any later re-measurement) without
// re-negotiating what "the corpus" means.
//
// Two product invariants are respected by construction, not by luck:
//   * every model of a domain carries the SAME presentation.domainLabel — V0037/V0038 raise 23514
//     on a conflicting label within a (tenant, domain), and a generator that drifted would fail
//     publication halfway through a 72-model corpus;
//   * every matching feature id starts with the name of a declared attribute — the server rejects
//     an unbound feature ("feature is not bound to a declared attribute by name prefix").
import { createHash } from "node:crypto";

// Twelve business domains with fixed Russian labels. The labels are what a steward actually reads
// in the workplace, so the corpus exercises the real presentation path rather than raw codes.
export const DOMAINS = [
  { slug: "procurement", label: "Закупки" },
  { slug: "backoffice", label: "Оргструктура" },
  { slug: "finance", label: "Финансы" },
  { slug: "logistics", label: "Логистика" },
  { slug: "sales", label: "Продажи" },
  { slug: "manufacturing", label: "Производство" },
  { slug: "quality", label: "Качество" },
  { slug: "assets", label: "Основные средства" },
  { slug: "projects", label: "Проекты" },
  { slug: "customers", label: "Клиенты" },
  { slug: "regulatory", label: "Регуляторика" },
  { slug: "service", label: "Сервис" },
];

// Six entity archetypes per domain. Each archetype fixes the singular/plural wording and the
// attribute set, so a generated model reads like a real model rather than like fuzz.
const ARCHETYPES = [
  {
    slug: "counterparty", singular: "Контрагент", plural: "Контрагенты",
    title: "legalName",
    attributes: [
      { name: "legalName", type: "string", required: true, classification: "internal", label: "Наименование", searchable: true },
      { name: "registryCode", type: "string", required: true, classification: "confidential", label: "Регистрационный код" },
      { name: "region", type: "string", required: false, classification: "internal", label: "Регион", searchable: true },
      { name: "contactEmail", type: "string", required: false, classification: "confidential", label: "Контактный адрес" },
      { name: "activeSince", type: "date", required: false, classification: "internal", label: "Действует с" },
    ],
    list: ["registryCode", "region", "activeSince"],
  },
  {
    slug: "unit", singular: "Подразделение", plural: "Подразделения",
    title: "name",
    attributes: [
      { name: "name", type: "string", required: true, classification: "internal", label: "Наименование", searchable: true },
      { name: "unitCode", type: "string", required: true, classification: "internal", label: "Код" },
      { name: "costCenter", type: "string", required: false, classification: "internal", label: "Центр затрат", searchable: true },
      { name: "headcount", type: "integer", required: false, classification: "internal", label: "Численность" },
    ],
    list: ["unitCode", "costCenter", "headcount"],
  },
  {
    slug: "position", singular: "Должность", plural: "Должности",
    title: "title",
    attributes: [
      { name: "title", type: "string", required: true, classification: "internal", label: "Наименование", searchable: true },
      { name: "positionCode", type: "string", required: true, classification: "internal", label: "Код должности" },
      { name: "grade", type: "string", required: false, classification: "internal", label: "Грейд" },
      { name: "unitCode", type: "string", required: false, classification: "internal", label: "Код подразделения", searchable: true },
    ],
    list: ["positionCode", "grade", "unitCode"],
  },
  {
    slug: "item", singular: "Номенклатура", plural: "Номенклатура",
    title: "itemName",
    attributes: [
      { name: "itemName", type: "string", required: true, classification: "internal", label: "Наименование", searchable: true },
      { name: "itemCode", type: "string", required: true, classification: "internal", label: "Артикул" },
      { name: "unitOfMeasure", type: "string", required: false, classification: "public", label: "Единица измерения" },
      { name: "netWeight", type: "decimal", required: false, classification: "internal", label: "Вес нетто" },
      { name: "hazardous", type: "boolean", required: false, classification: "internal", label: "Опасный груз" },
    ],
    list: ["itemCode", "unitOfMeasure", "netWeight"],
  },
  {
    slug: "location", singular: "Площадка", plural: "Площадки",
    title: "locationName",
    attributes: [
      { name: "locationName", type: "string", required: true, classification: "internal", label: "Наименование", searchable: true },
      { name: "locationCode", type: "string", required: true, classification: "internal", label: "Код площадки" },
      { name: "address", type: "string", required: false, classification: "confidential", label: "Адрес", searchable: true },
      { name: "capacity", type: "integer", required: false, classification: "internal", label: "Вместимость" },
    ],
    list: ["locationCode", "address", "capacity"],
  },
  {
    slug: "agreement", singular: "Соглашение", plural: "Соглашения",
    title: "agreementName",
    attributes: [
      { name: "agreementName", type: "string", required: true, classification: "internal", label: "Наименование", searchable: true },
      { name: "agreementNumber", type: "string", required: true, classification: "internal", label: "Номер" },
      { name: "validUntil", type: "date", required: false, classification: "internal", label: "Действует до" },
      { name: "amount", type: "decimal", required: false, classification: "restricted", label: "Сумма" },
    ],
    list: ["agreementNumber", "validUntil", "amount"],
  },
];

// Deterministic UUID (v5-shaped) so a re-run of the fixture replays idempotently instead of
// creating a second corpus.
export function detUuid(seedText) {
  const h = createHash("sha256").update(seedText).digest();
  const b = Buffer.from(h.subarray(0, 16));
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = b.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// Deterministic 32-bit stream — no Math.random anywhere in the corpus.
export function rng(seedText) {
  let state = createHash("sha256").update(seedText).digest().readUInt32BE(0) || 1;
  return () => {
    state ^= state << 13; state >>>= 0;
    state ^= state >> 17;
    state ^= state << 5; state >>>= 0;
    return state / 0x1_0000_0000;
  };
}

export const canonicalJson = (value) => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
};

export const checksumOf = (payload) => createHash("sha256").update(canonicalJson(payload)).digest("hex");

// The blocking attribute is the archetype's business code: it is what a real matching model blocks
// on, and it keeps candidate sets small (pairs), so the corpus does not degenerate into one giant
// cluster that would measure the cluster guard instead of the pipeline.
function blockingAttribute(archetype) {
  return archetype.attributes[1].name;
}

// The attribute whose disagreement makes a same-code pair a HUMAN decision rather than an
// automatic merge. Modelling it explicitly gives the corpus both behaviours the stewardship UI
// has to cope with — auto-merged clusters and a real duplicate queue — instead of only one.
function conflictAttribute(archetype) {
  return archetype.attributes[2].name;
}

export function modelDefinition(domain, archetype, entityType) {
  const blocking = blockingAttribute(archetype);
  const conflict = conflictAttribute(archetype);
  const titleAttr = archetype.title;
  const survivorship = {};
  for (const attribute of archetype.attributes) {
    survivorship[attribute.name] = { id: `${attribute.name}Recent`, version: 1, kind: "mostRecent" };
  }
  return {
    apiVersion: "datapulse.io/v1",
    domain: domain.slug,
    entityType,
    version: 1,
    attributes: archetype.attributes.map((a) => ({ ...a })),
    matching: {
      blockingKeys: [[blocking]],
      features: [
        { id: `${blocking}Exact`, version: 1, kind: "exact", weight: 100 },
        // weight 0: this feature decides nothing by score, it only raises the conflict flag when
        // two same-code records disagree on it, which routes the pair to review instead of merge.
        { id: `${conflict}Conflict`, version: 1, kind: "conflict", weight: 0 },
      ],
      maxClusterSize: 8,
      decision: { autoMatchAt: 100, reviewAt: 60, conflictFeatures: [`${conflict}Conflict`] },
    },
    survivorship,
    quality: [
      { id: `${titleAttr}Required`, severity: "error", kind: "required", attribute: titleAttr, message: "наименование обязательно" },
      { id: `${blocking}Required`, severity: "error", kind: "required", attribute: blocking, message: "код обязателен" },
    ],
    approvalPolicies: {
      publication: { requiredRoles: ["data_steward"], minApprovals: 1 },
    },
    lifecycle: {
      initialState: "draft",
      states: ["draft", "published"],
      transitions: [
        {
          event: "publish", from: "draft", to: "published",
          guards: ["noCriticalIssues", "reasonRequired", "validationPassed"],
          approvalPolicy: "publication",
        },
      ],
    },
    presentation: {
      // Identical for every model of this domain — the V0037/V0038 invariant.
      domainLabel: domain.label,
      singularLabel: archetype.singular,
      pluralLabel: archetype.plural,
      titleAttribute: titleAttr,
      listAttributes: archetype.list,
    },
  };
}

// The corpus plan: which models exist, which of them are "large", how many records each holds.
export function planCorpus({ domains, typesPerDomain, largeTypes, recordsPerLargeType, recordsPerSmallType, seed }) {
  const models = [];
  for (let d = 0; d < domains; d += 1) {
    const domain = DOMAINS[d % DOMAINS.length];
    for (let t = 0; t < typesPerDomain; t += 1) {
      const archetype = ARCHETYPES[t % ARCHETYPES.length];
      const entityType = `${domain.slug}-${archetype.slug}`;
      models.push({
        entityType,
        modelId: entityType,
        domain,
        archetype,
        definition: modelDefinition(domain, archetype, entityType),
      });
    }
  }
  // Large types are spread across DIFFERENT domains so the browser measurement cannot accidentally
  // sit on one domain that happens to be cheap.
  const largeIndexes = new Set();
  for (let i = 0; i < largeTypes && i < models.length; i += 1) {
    largeIndexes.add(Math.floor((i * models.length) / Math.max(1, largeTypes)));
  }
  return models.map((m, index) => ({
    ...m,
    large: largeIndexes.has(index),
    recordCount: largeIndexes.has(index) ? recordsPerLargeType : recordsPerSmallType,
    seed: `${seed}:${m.entityType}`,
  }));
}

const REGIONS = ["Москва", "Санкт-Петербург", "Новосибирск", "Екатеринбург", "Казань", "Нижний Новгород", "Самара", "Ростов-на-Дону"];
const GRADES = ["G7", "G8", "G9", "G10", "G11"];
const UOM = ["шт", "кг", "л", "м", "упак"];

// Records for one model. Roughly one in twenty records repeats an earlier business code, which is
// what gives the pipeline real merge work (auto-match into an existing cluster) instead of a
// degenerate corpus where every record is trivially unique.
export function planRecords(model, count) {
  const next = rng(model.seed);
  const conflict = conflictAttribute(model.archetype);
  const records = [];
  for (let i = 0; i < count; i += 1) {
    const isDuplicate = i > 20 && next() < 0.05;
    const duplicateOf = isDuplicate ? i - 1 - Math.floor(next() * 20) : null;
    // Half of the duplicates agree on the conflict attribute (the pipeline merges them into one
    // master); the other half disagree (the pipeline files a duplicate case for a human).
    const agrees = isDuplicate ? next() < 0.5 : false;
    const codeIndex = duplicateOf ?? i;
    const payload = {};
    for (const attribute of model.archetype.attributes) {
      const valueIndex = attribute.name === conflict && agrees ? duplicateOf : i;
      payload[attribute.name] = attributeValue(attribute, model, valueIndex, codeIndex, next);
    }
    records.push({
      externalId: `${model.entityType}-${String(i).padStart(6, "0")}`,
      sourceSystem: i % 3 === 0 ? "erp" : "crm",
      payload,
      duplicateOf,
      expected: isDuplicate ? (agrees ? "auto-merge" : "review") : "new-master",
    });
  }
  return records;
}

function attributeValue(attribute, model, index, codeIndex, next) {
  const blocking = blockingAttribute(model.archetype);
  if (attribute.name === blocking) return `${model.archetype.slug.toUpperCase()}-${String(codeIndex).padStart(6, "0")}`;
  switch (attribute.type) {
    case "integer": return 1 + Math.floor(next() * 500);
    case "decimal": return Number((next() * 10000).toFixed(3));
    case "boolean": return next() < 0.2;
    case "date": return `20${20 + (index % 6)}-0${1 + (index % 9)}-1${index % 10}`;
    case "instant": return `20${20 + (index % 6)}-01-15T10:00:0${index % 10}Z`;
    default: break;
  }
  if (attribute.name === "region") return REGIONS[index % REGIONS.length];
  if (attribute.name === "grade") return GRADES[index % GRADES.length];
  if (attribute.name === "unitOfMeasure") return UOM[index % UOM.length];
  if (attribute.name === "contactEmail") return `contact${index}@example.test`;
  if (attribute.name === "address") return `${REGIONS[index % REGIONS.length]}, ул. Промышленная, ${1 + (index % 90)}`;
  if (attribute.name === "unitCode" || attribute.name === "costCenter") return `CC-${String(index % 400).padStart(4, "0")}`;
  return `${model.archetype.singular} ${String(index).padStart(6, "0")}`;
}
