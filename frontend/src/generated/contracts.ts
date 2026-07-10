// GENERATED. Changes are overwritten by contracts.
export const operations = {
  "appendSourceRecord": { method: "POST", path: "/source-records" },
  "appendSourceRecordsBulk": { method: "POST", path: "/source-records/bulk" },
  "approveChangeRequest": { method: "POST", path: "/change-requests/{changeRequestId}/approve" },
  "createChangeRequest": { method: "POST", path: "/entities/{entityId}/change-requests" },
  "createIngestionBatch": { method: "POST", path: "/ingestion-batches" },
  "createModel": { method: "POST", path: "/models" },
  "getChangeRequest": { method: "GET", path: "/change-requests/{changeRequestId}" },
  "getEntityLineage": { method: "GET", path: "/entities/{entityType}/{entityId}/lineage" },
  "getEntityVersion": { method: "GET", path: "/entities/{entityType}/{entityId}/versions/{version}" },
  "getGoldenRecord": { method: "GET", path: "/entities/{entityType}/{entityId}" },
  "getIngestionBatch": { method: "GET", path: "/ingestion-batches/{batchId}" },
  "getMatchCase": { method: "GET", path: "/match-cases/{matchCaseId}" },
  "listChangeRequests": { method: "GET", path: "/change-requests" },
  "listEntities": { method: "GET", path: "/entities/{entityType}" },
  "listEntitySources": { method: "GET", path: "/entities/{entityType}/{entityId}/sources" },
  "listEntityVersions": { method: "GET", path: "/entities/{entityType}/{entityId}/versions" },
  "listMatchCases": { method: "GET", path: "/match-cases" },
  "listModelVersions": { method: "GET", path: "/models/{modelId}/versions" },
  "listModels": { method: "GET", path: "/models" },
  "mergeMatchCase": { method: "POST", path: "/match-cases/{matchCaseId}/merge" },
  "publishChangeRequest": { method: "POST", path: "/change-requests/{changeRequestId}/publish" },
  "publishModel": { method: "POST", path: "/models/{modelId}/publish" },
  "rejectChangeRequest": { method: "POST", path: "/change-requests/{changeRequestId}/reject" },
  "rejectMatchCase": { method: "POST", path: "/match-cases/{matchCaseId}/reject" },
  "submitChangeRequest": { method: "POST", path: "/change-requests/{changeRequestId}/submit" },
  "unmergeEntity": { method: "POST", path: "/entities/{entityType}/{entityId}/unmerge" },
  "validateModel": { method: "POST", path: "/models/{modelId}/validate" },
} as const;

export type OperationId = keyof typeof operations;
export type EventType = "cannot-link.recorded.v1" | "change-request.approved.v1" | "change-request.created.v1" | "change-request.published.v1" | "change-request.rejected.v1" | "change-request.submitted.v1" | "entity.membership-added.v1" | "entity.membership-removed.v1" | "golden-record.calculated.v1" | "golden-record.published.v1" | "golden-record.quality-changed.v1" | "ingestion.batch-closed.v1" | "ingestion.batch-registered.v1" | "match-case.resolved.v1" | "match-case.review-required.v1" | "model.drafted.v1" | "model.published.v1" | "source-record.received.v1" | "source-record.rejected.v1";
