export type Uuid = string;

export type AcceptedCommand = Readonly<{
  commandId: Uuid;
  status: "accepted";
}>;

export type PipelineBusinessReferenceTarget = Readonly<{
  resourceType: string;
  resourceId: Uuid;
  entityType?: string;
}>;

export type PipelineBusinessReference = Readonly<{
  label: string;
  context?: string;
  target?: PipelineBusinessReferenceTarget;
}>;

export type PipelineQuarantineEntry = Readonly<{
  eventId: Uuid;
  consumer: string;
  eventType: string;
  aggregateType: string;
  aggregateId: Uuid;
  correlationId?: Uuid | null;
  occurredAt: string;
  quarantinedAt: string;
  attempts: number;
  lastErrorCode?: string | null;
  failureClass?: "event" | "infrastructure" | null;
  redriveCount: number;
  businessReference?: PipelineBusinessReference;
}>;

export type PipelineQuarantinePage = Readonly<{
  items: readonly PipelineQuarantineEntry[];
  nextPageToken?: string | null;
}>;

export type Problem = Readonly<{
  type: string;
  title: string;
  status: number;
  detail?: string;
  requestId: Uuid;
}>;

export type AttributeAlternative = Readonly<{
  sourceRecordVersionId: Uuid;
  value: unknown;
  confidence?: number;
}>;

export type AttributeProvenance = Readonly<{
  attributePath: string;
  sourceRecordVersionId: Uuid;
  selectionRuleId: string;
  confidence: number;
  manualOverride?: boolean;
  selectedAt: string;
  selectedValue?: unknown;
  alternatives?: readonly AttributeAlternative[];
  sourceSystem?: string;
  sourceExternalId?: string;
}>;

export type GoldenRecord = Readonly<{
  entityId: Uuid;
  entityType: string;
  version: number;
  schemaVersion: number;
  payload: Record<string, unknown>;
  lifecycleState: string;
  qualityScore: number;
  provenance: readonly AttributeProvenance[];
}>;

export type EntitySummaryValue = Readonly<{
  attribute: string;
  label: string;
  value?: string;
}>;

export type GoldenRecordSummary = Readonly<{
  entityId: Uuid;
  entityType: string;
  version: number;
  lifecycleState: string;
  qualityScore: number;
  updatedAt: string;
  displayName?: string;
  summaryValues?: readonly EntitySummaryValue[];
  sourceSystems?: string;
}>;

export type EntityPage = Readonly<{
  items: readonly GoldenRecordSummary[];
  nextPageToken?: string;
}>;

export type GoldenRecordVersionSummary = Readonly<{
  version: number;
  status: "calculated" | "published";
  lifecycleState: string;
  qualityScore: number;
  calculatedAt: string;
  publishedAt?: string;
}>;

export type EntityVersionPage = Readonly<{
  items: readonly GoldenRecordVersionSummary[];
  nextPageToken?: string;
}>;

export type EntityMembership = Readonly<{
  sourceRecordId: Uuid;
  sourceSystem: string;
  sourceEntityType: string;
  externalId: string;
  membershipType: "automatic" | "manual" | "trusted-link" | "imported-link";
  addedAt: string;
  removedAt?: string;
}>;

export type EntityMembershipPage = Readonly<{
  items: readonly EntityMembership[];
}>;

export type LineageEvent = Readonly<{
  occurredAt: string;
  action: string;
  objectType: string;
  objectId: Uuid;
  actor: string;
  reason?: string;
  newVersion?: number;
  details?: Record<string, unknown>;
}>;

export type EntityLineage = Readonly<{
  entityId: Uuid;
  entityType: string;
  timeline: readonly LineageEvent[];
}>;

export type MatchCaseStatus = "open" | "merged" | "rejected" | "superseded";
export type MatchCaseDecision = "review-required" | "conflict" | "cannot-link";

export type MatchExplanation = Readonly<{
  ruleId: string;
  ruleVersion?: number;
  feature: string;
  value: number;
  contribution: number;
  policyVersion?: number;
}>;

export type SourceRecordPreview = Readonly<{
  sourceRecordId: Uuid;
  sourceSystem: string;
  sourceEntityType: string;
  externalId: string;
  payload: Record<string, unknown>;
}>;

export type MatchCaseSummary = Readonly<{
  matchCaseId: Uuid;
  entityType: string;
  status: MatchCaseStatus;
  decision: MatchCaseDecision;
  score: number;
  createdAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
}>;

export type MatchCase = MatchCaseSummary &
  Readonly<{
    left: SourceRecordPreview;
    right: SourceRecordPreview;
    explanations: readonly MatchExplanation[];
  }>;

export type MatchCasePage = Readonly<{
  items: readonly MatchCaseSummary[];
  nextPageToken?: string;
}>;

export type ChangeOperation = Readonly<{
  op: "add" | "remove" | "replace" | "test";
  path: string;
  value?: unknown;
}>;

export type ChangeRequestStatus = "draft" | "submitted" | "approved" | "rejected" | "published";

export type ChangeRequestSummary = Readonly<{
  changeRequestId: Uuid;
  entityId: Uuid;
  status: ChangeRequestStatus;
  baseVersion: number;
  reason: string;
  requestedBy: string;
  createdAt: string;
  decidedBy?: string;
  decidedAt?: string;
}>;

export type ChangeRequestDetail = ChangeRequestSummary &
  Readonly<{
    entityType: string;
    changes: readonly ChangeOperation[];
  }>;

export type ChangeRequestPage = Readonly<{
  items: readonly ChangeRequestSummary[];
  nextPageToken?: string;
}>;

export type IngestionBatch = Readonly<{
  batchId: Uuid;
  sourceSystem: string;
  status: "open" | "closed" | "failed";
  submittedCount: number;
  acceptedCount: number;
  rejectedCount: number;
  createdAt: string;
  closedAt?: string;
}>;

export type ModelPresentationSummary = Readonly<{
  domainLabel: string;
  singularLabel: string;
  pluralLabel: string;
}>;

export type ModelSummary = Readonly<{
  modelId: string;
  domain?: string;
  entityType?: string;
  latestVersion: number;
  status: "draft" | "published" | "deprecated";
  presentation?: ModelPresentationSummary;
}>;

export type ModelPage = Readonly<{
  items: readonly ModelSummary[];
  nextPageToken?: string;
}>;

export type MasteringPolicy = Readonly<{
  id: Uuid;
  domain: string;
  entityType: string;
  version: number;
  status: "draft" | "published";
  componentVersions: Readonly<Record<string, unknown>>;
  reason: string;
  createdBy: string;
  approvedBy?: string;
  createdAt: string;
  publishedAt?: string;
}>;

export type MasteringPolicyPage = Readonly<{ items: readonly MasteringPolicy[] }>;

export type PolicyDiff = Readonly<{ changes: readonly string[] }>;

export type ModelPresentation = Readonly<{
  domainLabel: string;
  singularLabel: string;
  pluralLabel: string;
  titleAttribute: string;
  listAttributes: readonly string[];
}>;

export type PublishedAttribute = Readonly<{
  name: string;
  type: "string" | "integer" | "decimal" | "boolean" | "date" | "instant" | "object" | "collection" | "reference";
  required: boolean;
  classification: "public" | "internal" | "confidential" | "restricted";
  deprecated?: boolean;
  searchable?: boolean;
  label?: string;
}>;

export type PublishedEntityModel = Readonly<{
  apiVersion: "datapulse.io/v1";
  domain: string;
  entityType: string;
  version: number;
  attributes: readonly PublishedAttribute[];
  presentation?: ModelPresentation;
}> &
  Readonly<Record<string, unknown>>;

export type PublishedModel = Readonly<{
  modelId: string;
  version: number;
  status: "draft" | "published" | "deprecated";
  definition: PublishedEntityModel;
}>;

export type QualityIssueSeverity = "info" | "warning" | "error" | "critical";

export type QualityIssueStatus = "open" | "acknowledged" | "waived" | "fixed" | "obsolete";

export type QualityIssue = Readonly<{
  issueId: Uuid;
  entityId: Uuid;
  ruleId: string;
  attributePath?: string;
  severity: QualityIssueSeverity;
  message: string;
  actualValue?: unknown;
  status: QualityIssueStatus;
  assignedTo?: string;
  resolvedBy?: string;
  resolutionReason?: string;
  createdAt: string;
  resolvedAt?: string;
}>;

export type QualityIssuePage = Readonly<{
  items: readonly QualityIssue[];
}>;

export type ManualOverrideView = Readonly<{
  overrideId: Uuid;
  entityId: Uuid;
  attributePath: string;
  value: unknown;
  lockedBy: string;
  reason: string;
  lockedAt: string;
  validUntil?: string;
}>;

export type ManualOverridePage = Readonly<{
  items: readonly ManualOverrideView[];
}>;

// ---- P3-I3 consumer delivery -------------------------------------------------------------------

export type DeliveryConsumer = Readonly<{
  consumerId: Uuid;
  iss: string;
  sub: string;
  displayName: string;
  active: boolean;
}>;

export type DeliverySubscription = Readonly<{
  subscriptionId: Uuid;
  consumerId: Uuid;
  entityType: string;
  active: boolean;
  targetFreshnessSeconds: number;
  projectionRevision: number;
  contractRevision: number;
}>;

export type DeliveryAdminSubscription = Omit<DeliverySubscription, "projectionRevision" | "contractRevision"> & Readonly<{
  projectionRevision: number | null;
  contractRevision: number | null;
  projectionState: "VALID" | "QUARANTINED" | "MISSING";
  fieldAllowlist: readonly string[] | null;
}>;

export type DeliverySnapshotPart = Readonly<{
  partNumber: number;
  itemCount: number;
  byteCount: number;
  sha256: string;
}>;

export type DeliverySnapshotManifest = Readonly<{
  snapshotId: Uuid;
  subscriptionId: Uuid;
  state: "READY";
  generation: number;
  cutAt: string;
  itemCount: number;
  partCount: number;
  byteCount: number;
  streamSha256: string;
  projectionRevision: number;
  contractRevision: number;
  entityType: string;
  mediaType: string;
  finalizedAt: string;
  retainedAtLeastUntil: string;
  parts: readonly DeliverySnapshotPart[];
}>;

export type DeliveryStatus = Readonly<{
  subscriptionId: Uuid;
  consumerId: Uuid;
  entityType: string;
  targetFreshnessSeconds: number;
  state: "NEVER_INSTALLED" | "FRESH" | "STALE" | "FAILED";
  lastInstalledSnapshotId?: Uuid;
  lastInstalledGeneration?: number;
  lastInstalledAt?: string;
  snapshotFinalizedAt?: string;
  ageSeconds?: number;
  lastAckAt?: string;
  lastErrorCode?: string;
  lastErrorMessage?: string;
  lastErrorGeneration?: number;
  lastErrorAt?: string;
}>;

export type DeliveryQuarantineEntry = Readonly<{
  masterEntityId: Uuid;
  publicationDecisionId: Uuid;
  decidedBy: string;
  decidedAt: string;
}>;

export type DeliveryChannelType = "jdbc-write" | "file-sftp" | "file-s3" | "file-smb";

export type DeliveryPushAttempt = Readonly<{
  attemptId: Uuid;
  snapshotId: Uuid;
  generation: number;
  status: "succeeded" | "failed";
  errorCode?: string;
  errorMessage?: string;
  bytesWritten?: number;
  pushedAt: string;
}>;

export type DeliveryChannel = Readonly<{
  channelId: Uuid;
  channelType: DeliveryChannelType;
  transportConfig: Readonly<Record<string, unknown>>;
  format?: "csv" | "ndjson" | "xlsx";
  active: boolean;
  lastGeneration?: number;
  lastStatus?: "running" | "succeeded" | "failed";
  lastErrorCode?: string;
  lastErrorMessage?: string;
  lastPushedAt?: string;
  lastAttempts: readonly DeliveryPushAttempt[];
}>;

// ---- P3-I2 source onboarding & mapping (admin/integration contour) --------------------------------

export type ConnectionType = "csv-file" | "rest-api" | "jdbc-pull" | "file-sftp" | "file-s3" | "file-smb";

export type SourceSystem = Readonly<{
  id: Uuid;
  code: string;
  name: string;
  description: string;
  connectionType: ConnectionType;
  status: string;
  createdAt: string;
  transportConfig?: Readonly<Record<string, unknown>>;
  scheduleSeconds?: number;
  freshnessExpectedSeconds?: number;
  lastRunAt?: string;
  lastRunStatus?: "running" | "succeeded" | "failed";
  lastRunError?: string;
  lastRunBatchId?: Uuid;
}>;

export type SourceSystemPage = Readonly<{ items: readonly SourceSystem[] }>;

export type ConnectorRunEventType = "run.started" | "run.succeeded" | "run.failed";

export type ConnectorRun = Readonly<{
  id: Uuid;
  sourceObjectId: Uuid;
  eventType: ConnectorRunEventType;
  batchId?: Uuid;
  errorCode?: string;
  errorMessage?: string;
  occurredAt: string;
  actor: string;
  reason: string;
}>;

export type ConnectorRunPage = Readonly<{ items: readonly ConnectorRun[] }>;

export type ConnectorAbsence = Readonly<{
  id: Uuid;
  externalId: string;
  runId: Uuid;
  status: "issue";
  message: string;
  createdAt: string;
}>;

export type ConnectorAbsencePage = Readonly<{ items: readonly ConnectorAbsence[] }>;

export type ConnectorPreviewRow = Readonly<{
  values: Readonly<Record<string, unknown>>;
  externalId?: string;
  status: "ready" | "rejected";
  payload?: Readonly<Record<string, unknown>>;
  error?: string;
}>;

export type ConnectorPreview = Readonly<{ items: readonly ConnectorPreviewRow[]; truncated: boolean }>;

export type SourceColumn = Readonly<{ name: string; type: string; samples?: readonly string[] }>;

export type SourceObject = Readonly<{
  id: Uuid;
  sourceSystemId: Uuid;
  code: string;
  name: string;
  columns: readonly SourceColumn[];
  createdAt: string;
}>;

export type SourceObjectPage = Readonly<{ items: readonly SourceObject[] }>;

export type ModelDefinition = Readonly<{
  modelId: string;
  version: number;
  status: string;
  definition: Record<string, unknown>;
}>;

export type MappingRow = Readonly<{
  sourceColumn: string;
  targetAttribute?: string;
  transform?: string;
  params?: Record<string, unknown>;
  ignore?: boolean;
}>;

export type MappingSummary = Readonly<{
  mappingDefinitionId: Uuid;
  sourceObjectId: Uuid;
  targetEntityType: string;
  activeVersion?: number;
  activeVersionId?: Uuid;
}>;

export type MappingPage = Readonly<{ items: readonly MappingSummary[] }>;

export type MappingVersion = Readonly<{
  id: Uuid;
  mappingDefinitionId: Uuid;
  version: number;
  mappings: readonly MappingRow[];
  checksum: string;
  status: string;
  createdAt: string;
}>;
