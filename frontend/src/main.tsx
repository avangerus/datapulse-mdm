import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { navigate, useRoute } from "./platform/router";
import type { Route } from "./platform/router";
import "./shared/ui/base.css";
import { OverviewScreen } from "./features/overview/OverviewScreen";
import { SearchScreen } from "./features/search/SearchScreen";
import { GoldenRecordScreen } from "./features/golden-record/GoldenRecordScreen";
import { LineageScreen } from "./features/lineage/LineageScreen";
import { QualityScreen } from "./features/quality/QualityScreen";
import { DuplicatesScreen } from "./features/duplicates/DuplicatesScreen";
import { DuplicateComparisonScreen } from "./features/duplicates/DuplicateComparisonScreen";
import { ChangeRequestsScreen } from "./features/change-requests/ChangeRequestsScreen";
import { OnboardingScreen } from "./features/onboarding/OnboardingScreen";
import { PipelineQuarantineScreen } from "./features/pipeline/PipelineQuarantineScreen";
import { beginLogin, completeLogin, isAuthenticated, logout } from "./platform/auth";
import { canConfigureSources, sessionIdentity } from "./platform/session";
import { translateMessage } from "./shared/i18n";
import { useModelCatalog } from "./shared/model-presentation";

type NavItem = Readonly<{ hash: string; title: string; match: string }>;
type NavGroup = Readonly<{ title: string; items: readonly NavItem[] }>;

// Information architecture for the responsible-for-data role. Only flows backed by a real
// read/write model are surfaced in the nav. Publications (no delivery API) and source
// onboarding (no model/registry API for a schema-driven form) are deferred to P3-I2 and
// intentionally kept out of the main navigation. Match is the leading path segment that
// keeps a nav item highlighted.
const DAILY_GROUP: NavGroup = {
  title: "Ежедневная работа",
  items: [
    { hash: "#/overview", title: "Обзор", match: "overview" },
    { hash: "#/entities", title: "Мастер-данные", match: "entities" },
    { hash: "#/duplicates", title: "Проверка дублей", match: "duplicates" },
    { hash: "#/change-requests", title: "Заявки на изменения", match: "change-requests" },
    { hash: "#/quality", title: "Качество", match: "quality" },
  ],
};

// The admin/integration «Настройка данных» group is shown ONLY to users who carry the mdm:configure
// realm role. This mirrors the backend's independent authorization — hiding the group is convenience,
// not the security boundary; the API returns 403 to anyone without the role regardless of the nav.
const ADMIN_GROUP: NavGroup = {
  title: "Настройка данных",
  items: [
    { hash: "#/onboarding", title: "Источники", match: "onboarding" },
    { hash: "#/pipeline", title: "Операции", match: "pipeline" },
  ],
};

function navGroups(): readonly NavGroup[] {
  return canConfigureSources() ? [DAILY_GROUP, ADMIN_GROUP] : [DAILY_GROUP];
}

const TITLES: Readonly<Record<string, string>> = {
  overview: "Обзор",
  entities: "Мастер-данные",
  search: "Мастер-данные",
  duplicates: "Проверка дублей",
  "match-cases": "Проверка дублей",
  "change-requests": "Заявки на изменения",
  quality: "Качество",
  onboarding: "Настройка данных",
  pipeline: "Операции",
  publications: "Публикации",
  ingestion: "Источники и загрузки",
};

function activeMatch(route: Route): string {
  const [head] = route.segments;
  if (head === undefined || head === "overview") return "overview";
  if (head === "search") return "entities";
  if (head === "match-cases") return "duplicates";
  return head;
}

// Client-side redirect for routes that are not part of the steward's allowed surface. This is a UX
// guard, NOT a security boundary — the backend scope/tenant checks remain authoritative. «Источники и
// загрузки» (integration/Postman-like form) and «Публикации» (no delivery read model yet) have no
// reliable steward-distinct role in the current identity setup, so per P3-I1-R2 their routes are
// removed for everyone until P3-I2; a direct hash navigation lands on the Обзор instead of a technical
// or dead-end screen. There is no code path that renders those screens, so query/hash/localStorage
// tampering cannot reach them.
const RESTRICTED_ROUTES: ReadonlySet<string> = new Set(["ingestion", "publications"]);

function Redirect(props: Readonly<{ to: string }>) {
  useEffect(() => {
    navigate(props.to);
  }, [props.to]);
  return <div className="dp-empty">Перенаправление…</div>;
}

function Screen() {
  const route = useRoute();
  const [head] = route.segments;
  if (head !== undefined && RESTRICTED_ROUTES.has(head)) {
    return <Redirect to="/overview" />;
  }
  switch (head) {
    case undefined:
    case "overview":
      return <OverviewScreen route={route} />;
    case "search":
      return <SearchScreen route={route} />;
    case "entities":
      if (route.segments[1] === undefined) return <SearchScreen route={route} />;
      return route.segments[3] === "lineage" ? <LineageScreen route={route} /> : <GoldenRecordScreen route={route} />;
    case "quality":
      return <QualityScreen route={route} />;
    case "duplicates":
      return <DuplicatesScreen route={route} />;
    case "match-cases":
      return <DuplicateComparisonScreen route={route} />;
    case "change-requests":
      return <ChangeRequestsScreen route={route} />;
    case "onboarding":
      // Role-gated: a user without mdm:configure is redirected to Обзор (the backend also refuses
      // every admin API call with 403, so this is UX only — not the security boundary).
      return canConfigureSources() ? <OnboardingScreen route={route} /> : <Redirect to="/overview" />;
    case "pipeline":
      return canConfigureSources() ? <PipelineQuarantineScreen route={route} /> : <Redirect to="/overview" />;
    default:
      return <div className="dp-empty">Страница не найдена: {route.path}</div>;
  }
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/u).filter(Boolean);
  if (parts.length === 0) return "—";
  if (parts.length === 1) return (parts[0] ?? "").slice(0, 2).toUpperCase();
  return `${(parts[0] ?? "")[0] ?? ""}${(parts[1] ?? "")[0] ?? ""}`.toUpperCase();
}

function Workspace() {
  const route = useRoute();
  const match = activeMatch(route);
  const identity = sessionIdentity();
  const userName = identity === undefined ? "—" : identity.displayName;
  const catalog = useModelCatalog();

  // Context-aware breadcrumb: on an entity route the crumb names the record's published domain and
  // plural type label (S1 presentation contract); elsewhere it stays domain-neutral.
  const entityType = route.segments[0] === "entities" ? route.segments[1] : undefined;
  const crumbContext =
    entityType === undefined
      ? "Корпоративные данные"
      : `${catalog.domainLabel(entityType) ?? "Корпоративные данные"} / ${catalog.typePlural(entityType)}`;

  return (
    <div className="dp-app">
      <aside className="dp-sidebar">
        <div className="dp-brand">
          <div className="dp-brand-logo" aria-hidden="true">
            D
          </div>
          <div>
            <b>DataPulse MDM</b>
            <small>Мастер-данные</small>
          </div>
        </div>
        {navGroups().map((group) => (
          <nav key={group.title} className="dp-sidenav-group" aria-label={group.title}>
            <div className="dp-sidenav-title">{group.title}</div>
            {group.items.map((item) => (
              <a
                key={item.hash}
                href={item.hash}
                aria-current={item.match === match ? "page" : undefined}
                className={item.match === match ? "dp-sidenav-link active" : "dp-sidenav-link"}
              >
                {item.title}
              </a>
            ))}
          </nav>
        ))}
        <div className="dp-side-note">
          <b>Корпоративные мастер-данные</b>
          <p>Рабочее место ответственного за данные. Единые мастер-записи, разбор дублей и согласование изменений.</p>
        </div>
      </aside>
      <div className="dp-workspace">
        <header className="dp-topbar">
          <div className="dp-crumb">
            {crumbContext} <span aria-hidden="true">/</span> <b>{TITLES[match] ?? "Обзор"}</b>
          </div>
          <div className="dp-topbar-actions">
            <span className="dp-user" title={userName}>
              <span className="dp-avatar" aria-hidden="true">
                {initials(userName)}
              </span>
              <span className="dp-user-name">{userName}</span>
            </span>
            <button className="dp-button secondary" type="button" onClick={logout}>
              Выйти
            </button>
          </div>
        </header>
        <main className="dp-main">
          <Screen />
        </main>
      </div>
    </div>
  );
}

function App() {
  const [auth, setAuth] = useState<"checking" | "anonymous" | "authenticated" | "error">("checking");
  const [authError, setAuthError] = useState("");
  useEffect(() => {
    completeLogin()
      .then(() => {
        const authed = isAuthenticated();
        setAuth(authed ? "authenticated" : "anonymous");
        // An integration specialist's primary workspace is «Настройка данных»: on a fresh landing (no
        // explicit route) send them there instead of the steward overview. Explicit navigation to Обзор
        // is untouched.
        if (authed) {
          const hash = window.location.hash.replace(/^#/, "");
          if ((hash === "" || hash === "/" || hash === "/overview") && canConfigureSources()) {
            navigate("/onboarding");
          }
        }
      })
      .catch((error: unknown) => {
        setAuthError(translateMessage(error instanceof Error ? error.message : "OIDC login failed"));
        setAuth("error");
      });
  }, []);
  if (auth === "checking") return <div className="dp-login"><div className="dp-panel">Проверка сессии…</div></div>;
  if (auth !== "authenticated") {
    return (
      <div className="dp-login">
        <div className="dp-panel">
          <h1>DataPulse MDM</h1>
          <p>Войдите, чтобы открыть рабочее место ответственного за данные.</p>
          {authError === "" ? null : <div className="dp-error">{authError}</div>}
          <button className="dp-button" type="button" onClick={() => void beginLogin()}>Войти</button>
        </div>
      </div>
    );
  }
  return <Workspace />;
}

const container = document.getElementById("root");
if (!container) throw new Error("Root container is missing");
createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
