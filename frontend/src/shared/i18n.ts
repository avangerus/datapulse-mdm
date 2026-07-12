// Central Russian label dictionary for internal enum codes and user-facing English
// error strings. `label(family, code)` returns the Russian label or the raw code when
// unknown, so a caller can always fall back to the technical value in a "Технические
// сведения" block. Generated contracts are never modified — English strings are wrapped
// here at the display site only.

export type LabelFamily =
  | "lifecycleState"
  | "changeRequestStatus"
  | "matchCaseStatus"
  | "matchDecision"
  | "severity"
  | "membershipType"
  | "patchOp"
  | "qualityIssueStatus"
  | "resolution"
  | "modelStatus"
  | "lifecycleEvent"
  | "batchStatus"
  | "versionStatus";

const DICTIONARY: Record<LabelFamily, Record<string, string>> = {
  lifecycleState: {
    draft: "Черновик",
    review: "На проверке",
    approved: "Согласовано",
    published: "Опубликовано",
    rejected: "Отклонено",
    archived: "В архиве",
    active: "Активно",
    retired: "Выведено",
    calculated: "Рассчитано",
    superseded: "Заменено",
  },
  changeRequestStatus: {
    draft: "Черновик",
    submitted: "На согласовании",
    approved: "Согласована",
    rejected: "Отклонена",
    published: "Опубликована",
  },
  matchCaseStatus: {
    open: "Открыто",
    merged: "Объединено",
    rejected: "Отклонено",
    superseded: "Заменено",
  },
  matchDecision: {
    "review-required": "Требует проверки",
    conflict: "Конфликт",
    "cannot-link": "Нельзя связать",
    "auto-match": "Авто-совпадение",
  },
  severity: {
    info: "Информация",
    warning: "Предупреждение",
    error: "Ошибка",
    critical: "Критично",
  },
  membershipType: {
    automatic: "Автоматически",
    manual: "Вручную",
    "trusted-link": "Доверенная связь",
    "imported-link": "Импортированная связь",
  },
  patchOp: {
    add: "Добавить",
    remove: "Удалить",
    replace: "Заменить",
    test: "Проверить",
  },
  qualityIssueStatus: {
    open: "Открыта",
    acknowledged: "Принята",
    waived: "Исключение",
    fixed: "Исправлена",
    obsolete: "Неактуальна",
  },
  resolution: {
    "no-match": "Не совпадение",
    "cannot-link": "Нельзя связать",
    defer: "Отложить",
  },
  modelStatus: {
    draft: "Черновик",
    published: "Опубликована",
    deprecated: "Устарела",
  },
  lifecycleEvent: {
    publish: "Опубликовать",
    approve: "Согласовать",
    submit: "Отправить",
    reject: "Отклонить",
  },
  batchStatus: {
    open: "Открыта",
    closed: "Закрыта",
    failed: "Ошибка",
  },
  versionStatus: {
    calculated: "Рассчитана",
    published: "Опубликована",
  },
};

export function label(family: LabelFamily, code: string): string {
  const value = DICTIONARY[family][code];
  return value === undefined ? code : value;
}

// OIDC scope code -> human-readable Russian right, for the «Права доступа» display. The raw
// scope codes stay in «Технические сведения».
const RIGHTS: Record<string, string> = {
  "mdm:read": "Просмотр данных",
  "mdm:ingest": "Загрузка данных",
  "mdm:steward": "Согласование и решения",
  "mdm:change": "Изменение записей",
  "mdm:model": "Модели (типы сущностей)",
  openid: "Вход в систему",
};

export function right(scope: string): string {
  return RIGHTS[scope] ?? scope;
}

// ---- Unified code -> business-name dictionaries (single source of truth) --------------------------
// Никаких точечных замен по компонентам: имена атрибутов, правила отбора, типы объектов и достоверность
// переводятся здесь. Сырые коды (attribute path, rule id, тип) остаются в «Технических сведениях».

const ENTITY_TYPES: Record<string, string> = {
  supplier: "Поставщик",
};

// Localized business name for an entity type; falls back to the raw code only for unknown types.
export function entityTypeLabel(code: string): string {
  return ENTITY_TYPES[code] ?? code;
}

const ATTRIBUTES: Record<string, string> = {
  legalName: "Юридическое наименование",
  name: "Наименование",
  fullName: "Полное имя",
  taxId: "ИНН",
  registrationNumber: "Регистрационный номер",
  kpp: "КПП",
  ogrn: "ОГРН",
  address: "Адрес",
  legalAddress: "Юридический адрес",
  postalAddress: "Почтовый адрес",
  phone: "Телефон",
  email: "Электронная почта",
  website: "Сайт",
  riskCategory: "Категория риска",
  status: "Статус",
  category: "Категория",
};

// A raw attribute name or JSON-pointer path ("/legalName") -> human business name. Unknown codes are
// humanised (camelCase -> «Camel case») rather than shown as a raw path.
export function attributeLabel(pathOrName: string): string {
  const name = pathOrName.startsWith("/") ? pathOrName.slice(1) : pathOrName;
  const known = ATTRIBUTES[name];
  if (known !== undefined) return known;
  const spaced = name.replace(/([a-z0-9])([A-Z])/gu, "$1 $2").replace(/[_-]+/gu, " ").trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

// Human explanation of how a Golden value was chosen — from the survivorship rule id or a manual/CR
// origin — WITHOUT leaking the raw rule id (that stays in «Технические сведения»).
export function selectionRuleLabel(ruleId: string, manualOverride?: boolean): string {
  if (manualOverride === true) return "Зафиксировано вручную";
  const id = ruleId.toLowerCase();
  if (id.includes("change-request") || id.includes("changerequest")) return "Внесено согласованной заявкой";
  if (id.includes("recent")) return "Самое свежее подтверждённое значение";
  if (id.includes("priority")) return "Приоритет системы-источника";
  if (id.includes("manual")) return "Зафиксировано вручную";
  if (id.includes("confirm")) return "Подтверждённое значение";
  return "Автоматический выбор по правилам";
}

// Confidence 0..1 -> plain word; the exact percent stays in «Технические сведения».
export function confidenceLabel(value: number | undefined): string {
  if (value === undefined) return "—";
  if (value >= 0.95) return "Очень высокая";
  if (value >= 0.8) return "Высокая";
  if (value >= 0.6) return "Средняя";
  return "Низкая";
}

// User-facing English error strings surfaced by the client transport / auth flow.
// Server-provided Problem titles are already localized and are left untouched.
const ERROR_MESSAGES: Record<string, string> = {
  "OIDC login failed": "Не удалось войти через систему авторизации",
  "Authentication is required": "Требуется вход в систему",
  "Mutation requires an idempotency key": "Для изменения требуется ключ идемпотентности",
  "Root container is missing": "Не найден корневой контейнер приложения",
  "OIDC token exchange returned no valid access token": "Служба авторизации не вернула действующий токен доступа",
  "OIDC token endpoint returned no access token": "Служба авторизации не вернула токен доступа",
  "OIDC token endpoint returned malformed JSON": "Служба авторизации вернула некорректный ответ",
  "OIDC callback state is invalid; login was cancelled for safety":
    "Проверка ответа авторизации не пройдена; вход отменён в целях безопасности",
};

const ERROR_PREFIXES: readonly (readonly [string, string])[] = [
  ["Missing path parameter: ", "Не указан параметр пути: "],
];

export function translateMessage(message: string): string {
  const exact = ERROR_MESSAGES[message];
  if (exact !== undefined) return exact;
  for (const [english, russian] of ERROR_PREFIXES) {
    if (message.startsWith(english)) return russian + message.slice(english.length);
  }
  return message;
}

export type GlossaryTerm = Readonly<{ term: string; definition: string }>;

export const GLOSSARY: readonly GlossaryTerm[] = [
  { term: "Источник", definition: "внешняя система, из которой пришли данные." },
  { term: "Загрузка", definition: "конкретная запись, полученная из источника." },
  {
    term: "Сопоставление",
    definition: "поиск записей об одной и той же сущности (кандидаты в дубликаты).",
  },
  { term: "Мастер-запись", definition: "объединённое доверенное представление сущности." },
  {
    term: "Заявка на изменение",
    definition: "предлагаемое изменение мастер-записи, проходящее согласование.",
  },
  {
    term: "Задача",
    definition:
      "действие, требующее внимания специалиста (разобрать дубликат, проверить проблему качества, согласовать заявку). Задачи собираются из разных источников; заявка — один из видов задач.",
  },
];
