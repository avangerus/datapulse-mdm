import { invoke } from "../platform/http";
import { readContext } from "../platform/session";
import type { ModelPage } from "./api-types";
import { useApiQuery } from "./use-api";

// The server answers GET /models one page at a time and caps a page at 200 entries. A single
// unpaged request therefore returns only the first page, and every entity-type <select> silently
// loses the tail of the catalogue: on a 72-model tenant the certification run observed 50 options
// and 9 of 12 domains, with the missing types unreachable from any screen.
//
// This loader keeps following nextPageToken until the catalogue is exhausted, so the selector shows
// what the tenant actually has. It deliberately does NOT change the information architecture — the
// control is still a native grouped combobox — because how a large catalogue should be navigated is
// a product decision for UAT-1, not something to settle inside a correctness fix.
//
// PAGE_LIMIT bounds the walk: a catalogue that needs more than this many pages is a signal that the
// selector must page/search on demand rather than pre-load, and that signal must reach the user as
// a visible limit rather than as a browser that never stops asking for more.
const PAGE_SIZE = 200;
const PAGE_LIMIT = 25;

// Every screen mounts several independent catalogue consumers (the breadcrumb plus each entity-type
// select), and each of them used to load the whole catalogue for itself: the certification run
// measured four identical catalogue round trips for a single screen. They are collapsed into one
// in-flight request shared by all consumers, with a short TTL so a newly published model still
// appears without a reload. This is request de-duplication only — nothing about how the catalogue
// is presented or navigated changes here.
const CACHE_TTL_MS = 30_000;
let cached: { at: number; promise: Promise<ModelPage> } | null = null;

export function loadCatalogue(): Promise<ModelPage> {
  const now = Date.now();
  if (cached !== null && now - cached.at < CACHE_TTL_MS) return cached.promise;
  const promise = loadAllPages().catch((error: unknown) => {
    cached = null;                       // a failed load must not be cached as the catalogue
    throw error;
  });
  cached = { at: now, promise };
  return promise;
}

export function useModels() {
  return useApiQuery(() => loadCatalogue(), []);
}

async function loadAllPages(): Promise<ModelPage> {
  let items: ModelPage["items"] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < PAGE_LIMIT; page += 1) {
    const response = await invoke<ModelPage>("listModels", readContext(), {
      query: { pageSize: PAGE_SIZE, ...(pageToken === undefined ? {} : { pageToken }) },
    });
    items = [...items, ...response.items];
    if (response.nextPageToken === undefined || response.nextPageToken === null) return { items } satisfies ModelPage;
    pageToken = response.nextPageToken;
  }
  // The page limit was reached with more catalogue still to come. The remaining token is carried
  // OUT rather than dropped, so the truncation is representable to callers instead of looking like
  // a complete catalogue — silently returning a short list is the defect this loader exists to fix.
  return (pageToken === undefined ? { items } : { items, nextPageToken: pageToken }) satisfies ModelPage;
}
