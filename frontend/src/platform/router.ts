import { useEffect, useState } from "react";

export type Route = Readonly<{
  path: string;
  segments: readonly string[];
  query: Readonly<Record<string, string>>;
}>;

function parseHash(hash: string): Route {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const [pathPart = "", queryPart = ""] = raw.split("?", 2);
  const path = pathPart.startsWith("/") ? pathPart : `/${pathPart}`;
  const segments = path.split("/").filter((segment) => segment !== "").map(decodeURIComponent);
  const query: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(queryPart)) {
    query[key] = value;
  }
  return { path, segments, query };
}

export function currentRoute(): Route {
  return parseHash(window.location.hash);
}

export function navigate(path: string): void {
  window.location.hash = path.startsWith("#") ? path : `#${path}`;
}

export function useRoute(): Route {
  const [route, setRoute] = useState<Route>(currentRoute);
  useEffect(() => {
    const listener = () => setRoute(currentRoute());
    window.addEventListener("hashchange", listener);
    return () => window.removeEventListener("hashchange", listener);
  }, []);
  return route;
}
