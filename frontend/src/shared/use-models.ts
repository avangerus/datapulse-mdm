import { invoke } from "../platform/http";
import { readContext } from "../platform/session";
import type { ModelPage } from "./api-types";
import { useApiQuery } from "./use-api";

// Shared loader for the entity-type catalogue (GET /models). Used to populate every
// entity-type <select> so a модель id is never hand-typed.
export function useModels() {
  return useApiQuery(() => invoke<ModelPage>("listModels", readContext(), {}), []);
}
