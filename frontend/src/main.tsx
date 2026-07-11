import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { useRoute } from "./platform/router";
import "./shared/ui/base.css";
import { OverviewScreen } from "./features/overview/OverviewScreen";
import { IngestionScreen } from "./features/ingestion/IngestionScreen";
import { SearchScreen } from "./features/search/SearchScreen";
import { GoldenRecordScreen } from "./features/golden-record/GoldenRecordScreen";
import { LineageScreen } from "./features/lineage/LineageScreen";
import { QualityScreen } from "./features/quality/QualityScreen";
import { DuplicatesScreen } from "./features/duplicates/DuplicatesScreen";
import { DuplicateComparisonScreen } from "./features/duplicates/DuplicateComparisonScreen";
import { ChangeRequestsScreen } from "./features/change-requests/ChangeRequestsScreen";
import { TaskQueueScreen } from "./features/tasks/TaskQueueScreen";
import { beginLogin, completeLogin, isAuthenticated, logout } from "./platform/auth";
import { translateMessage } from "./shared/i18n";

const NAV = [
  { hash: "#/overview", title: "Обзор" },
  { hash: "#/ingestion", title: "Источники и загрузки" },
  { hash: "#/entities", title: "Мастер-записи" },
  { hash: "#/quality", title: "Качество данных" },
  { hash: "#/duplicates", title: "Дубликаты" },
  { hash: "#/tasks", title: "Задачи" },
  { hash: "#/change-requests", title: "Заявки на изменение" },
] as const;

function isActive(routePath: string, hash: string): boolean {
  const target = hash.slice(1);
  if (target === "/overview") return routePath === "/" || routePath.startsWith("/overview");
  return routePath.startsWith(target);
}

function Screen() {
  const route = useRoute();
  const [head] = route.segments;
  switch (head) {
    case undefined:
    case "overview":
      return <OverviewScreen route={route} />;
    case "ingestion":
      return <IngestionScreen route={route} />;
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
    case "tasks":
      return <TaskQueueScreen route={route} />;
    default:
      return <div className="dp-empty">Страница не найдена: {route.path}</div>;
  }
}

function App() {
  const route = useRoute();
  const [auth, setAuth] = useState<"checking" | "anonymous" | "authenticated" | "error">("checking");
  const [authError, setAuthError] = useState("");
  useEffect(() => {
    completeLogin()
      .then(() => setAuth(isAuthenticated() ? "authenticated" : "anonymous"))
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
          <p>Войдите через staging Keycloak, чтобы открыть рабочее место.</p>
          {authError === "" ? null : <div className="dp-error">{authError}</div>}
          <button className="dp-button" type="button" onClick={() => void beginLogin()}>Войти</button>
        </div>
      </div>
    );
  }
  return (
    <div className="dp-shell">
      <header className="dp-header">
        <h1>DataPulse MDM</h1>
        <nav className="dp-nav">
          {NAV.map((item) => (
            <a
              key={item.hash}
              href={item.hash}
              aria-current={isActive(route.path, item.hash) ? "page" : undefined}
              className={isActive(route.path, item.hash) ? "active" : ""}
            >
              {item.title}
            </a>
          ))}
        </nav>
        <button className="dp-button secondary dp-logout" type="button" onClick={logout}>Выйти</button>
      </header>
      <main className="dp-main">
        <Screen />
      </main>
    </div>
  );
}

const container = document.getElementById("root");
if (!container) throw new Error("Root container is missing");
createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
