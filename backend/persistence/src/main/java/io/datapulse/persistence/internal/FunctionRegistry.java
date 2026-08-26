package io.datapulse.persistence.internal;

import java.util.List;
import java.util.Map;

public final class FunctionRegistry {

    public enum Kind { UUID, TEXT, BIGINT, INTEGER, NUMERIC, BOOLEAN, JSONB, UUID_ARRAY, TIMESTAMPTZ }

    public record SqlParam(String name, Kind kind) {
    }

    public record FunctionBinding(String function, List<SqlParam> params) {
        public String sql() {
            var placeholders = String.join(", ", java.util.Collections.nCopies(params.size(), "?"));
            return "SELECT " + function + "(" + placeholders + ")";
        }
    }

    private static final List<SqlParam> CONTEXT_PREFIX = List.of(
            new SqlParam("p_tenant_id", Kind.UUID),
            new SqlParam("p_actor_id", Kind.TEXT),
            new SqlParam("p_request_id", Kind.UUID),
            new SqlParam("p_correlation_id", Kind.UUID),
            new SqlParam("p_idempotency_key", Kind.UUID)
    );

    private static final Map<String, FunctionBinding> BINDINGS = Map.ofEntries(
            Map.entry("append-source-record", binding("mdm_api.append_source_record",
                    new SqlParam("p_source_system", Kind.TEXT),
                    new SqlParam("p_source_entity_type", Kind.TEXT),
                    new SqlParam("p_external_id", Kind.TEXT),
                    new SqlParam("p_canonical_entity_type", Kind.TEXT),
                    new SqlParam("p_schema_version", Kind.BIGINT),
                    new SqlParam("p_original_payload", Kind.JSONB),
                    new SqlParam("p_normalized_payload", Kind.JSONB),
                    new SqlParam("p_checksum", Kind.TEXT),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("append-source-record-batched", binding("mdm_api.append_source_record_batched",
                    new SqlParam("p_batch_id", Kind.UUID),
                    new SqlParam("p_source_system", Kind.TEXT),
                    new SqlParam("p_source_entity_type", Kind.TEXT),
                    new SqlParam("p_external_id", Kind.TEXT),
                    new SqlParam("p_canonical_entity_type", Kind.TEXT),
                    new SqlParam("p_schema_version", Kind.BIGINT),
                    new SqlParam("p_original_payload", Kind.JSONB),
                    new SqlParam("p_normalized_payload", Kind.JSONB),
                    new SqlParam("p_checksum", Kind.TEXT),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("reject-source-record", binding("mdm_api.reject_source_record",
                    new SqlParam("p_batch_id", Kind.UUID),
                    new SqlParam("p_source_system", Kind.TEXT),
                    new SqlParam("p_source_entity_type", Kind.TEXT),
                    new SqlParam("p_external_id", Kind.TEXT),
                    new SqlParam("p_error_code", Kind.TEXT),
                    new SqlParam("p_error_message", Kind.TEXT),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("register-ingestion-batch", binding("mdm_api.register_ingestion_batch",
                    new SqlParam("p_source_system", Kind.TEXT),
                    new SqlParam("p_expected_count", Kind.BIGINT),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("close-ingestion-batch", binding("mdm_api.close_ingestion_batch",
                    new SqlParam("p_batch_id", Kind.UUID),
                    new SqlParam("p_submitted_count", Kind.BIGINT),
                    new SqlParam("p_accepted_count", Kind.BIGINT),
                    new SqlParam("p_rejected_count", Kind.BIGINT),
                    new SqlParam("p_status", Kind.TEXT),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("load-ingestion-batch", binding("mdm_api.load_ingestion_batch",
                    new SqlParam("p_source_system", Kind.TEXT),
                    new SqlParam("p_records", Kind.JSONB),
                    new SqlParam("p_rejections", Kind.JSONB),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("create-model-version", binding("mdm_api.create_model_version",
                    new SqlParam("p_model_id", Kind.TEXT),
                    new SqlParam("p_definition", Kind.JSONB),
                    new SqlParam("p_checksum", Kind.TEXT),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("publish-model-version", binding("mdm_api.publish_model_version",
                    new SqlParam("p_model_id", Kind.TEXT),
                    new SqlParam("p_base_version", Kind.BIGINT),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("add-membership", binding("mdm_api.add_membership",
                    new SqlParam("p_entity_type", Kind.TEXT),
                    new SqlParam("p_source_record_id", Kind.UUID),
                    new SqlParam("p_target_master_entity_id", Kind.UUID),
                    new SqlParam("p_membership_type", Kind.TEXT),
                    new SqlParam("p_match_decision_id", Kind.UUID),
                    new SqlParam("p_explanations", Kind.JSONB),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("record-match-case", binding("mdm_api.record_match_case",
                    new SqlParam("p_entity_type", Kind.TEXT),
                    new SqlParam("p_left_source_record_id", Kind.UUID),
                    new SqlParam("p_right_source_record_id", Kind.UUID),
                    new SqlParam("p_decision", Kind.TEXT),
                    new SqlParam("p_score", Kind.NUMERIC),
                    new SqlParam("p_explanations", Kind.JSONB),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("record-cannot-link", binding("mdm_api.record_cannot_link",
                    new SqlParam("p_entity_type", Kind.TEXT),
                    new SqlParam("p_left_source_record_id", Kind.UUID),
                    new SqlParam("p_right_source_record_id", Kind.UUID),
                    new SqlParam("p_reason", Kind.TEXT))),
            // The single lifecycle-transition entrypoint (W7 V0070): transition_lifecycle_guarded
            // performs the archive link-integrity check (restrict/flag) and delegates to the frozen
            // base function. The base calculate_golden_record and publish_golden_record are no
            // longer reachable from the application (also REVOKEd from app_runtime in V0014);
            // intermediate golden calculation goes through the atomic
            // calculate-golden-record-with-issues wrapper used by the worker.
            Map.entry("transition-lifecycle", binding("mdm_api.transition_lifecycle_guarded",
                    new SqlParam("p_master_entity_id", Kind.UUID),
                    new SqlParam("p_event", Kind.TEXT),
                    new SqlParam("p_base_version", Kind.BIGINT),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("create-change-request", binding("mdm_api.create_change_request",
                    new SqlParam("p_master_entity_id", Kind.UUID),
                    new SqlParam("p_base_version", Kind.BIGINT),
                    new SqlParam("p_patch", Kind.JSONB),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("transition-change-request", binding("mdm_api.transition_change_request",
                    new SqlParam("p_change_request_id", Kind.UUID),
                    new SqlParam("p_action", Kind.TEXT),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("publish-change-request", binding("mdm_api.publish_change_request",
                    new SqlParam("p_change_request_id", Kind.UUID),
                    new SqlParam("p_final_payload", Kind.JSONB),
                    new SqlParam("p_provenance", Kind.JSONB),
                    new SqlParam("p_quality_score", Kind.NUMERIC),
                    new SqlParam("p_lifecycle_state", Kind.TEXT),
                    new SqlParam("p_reason", Kind.TEXT))),
            // W7 V0069: redirect-aware merge wrapper (frozen base + append-only redirect map).
            Map.entry("merge-match-case", binding("mdm_api.merge_match_case_with_redirect",
                    new SqlParam("p_match_case_id", Kind.UUID),
                    new SqlParam("p_target_master_entity_id", Kind.UUID),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("reject-match-case", binding("mdm_api.reject_match_case",
                    new SqlParam("p_match_case_id", Kind.UUID),
                    new SqlParam("p_resolution", Kind.TEXT),
                    new SqlParam("p_reason", Kind.TEXT))),
            // W7 V0069: redirect-aware unmerge wrapper (interval closure + T31 ambiguity queue).
            Map.entry("unmerge-entity", binding("mdm_api.unmerge_entity_with_redirect",
                    new SqlParam("p_master_entity_id", Kind.UUID),
                    new SqlParam("p_source_record_ids", Kind.UUID_ARRAY),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("resolve-validation-issue", binding("mdm_api.resolve_validation_issue",
                    new SqlParam("p_issue_id", Kind.UUID),
                    new SqlParam("p_new_status", Kind.TEXT),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("set-manual-override", binding("mdm_api.set_manual_override",
                    new SqlParam("p_master_entity_id", Kind.UUID),
                    new SqlParam("p_attribute_path", Kind.TEXT),
                    new SqlParam("p_value", Kind.JSONB),
                    new SqlParam("p_valid_until", Kind.TIMESTAMPTZ),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("release-manual-override", binding("mdm_api.release_manual_override",
                    new SqlParam("p_override_id", Kind.UUID),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("record-lifecycle-approval", binding("mdm_api.record_lifecycle_approval",
                    new SqlParam("p_master_entity_id", Kind.UUID),
                    new SqlParam("p_event", Kind.TEXT),
                    new SqlParam("p_base_version", Kind.BIGINT),
                    new SqlParam("p_approver_role", Kind.TEXT),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("calculate-golden-record-with-issues", binding("mdm_api.calculate_golden_record",
                    new SqlParam("p_master_entity_id", Kind.UUID),
                    new SqlParam("p_schema_version", Kind.BIGINT),
                    new SqlParam("p_payload", Kind.JSONB),
                    new SqlParam("p_quality_score", Kind.NUMERIC),
                    new SqlParam("p_lifecycle_state", Kind.TEXT),
                    new SqlParam("p_provenance", Kind.JSONB),
                    new SqlParam("p_issues", Kind.JSONB),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("publish-change-request-with-issues", binding("mdm_api.publish_change_request",
                    new SqlParam("p_change_request_id", Kind.UUID),
                    new SqlParam("p_final_payload", Kind.JSONB),
                    new SqlParam("p_provenance", Kind.JSONB),
                    new SqlParam("p_quality_score", Kind.NUMERIC),
                    new SqlParam("p_lifecycle_state", Kind.TEXT),
                    new SqlParam("p_issues", Kind.JSONB),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("create-source-system", binding("mdm_api.create_source_system",
                    new SqlParam("p_name", Kind.TEXT),
                    new SqlParam("p_description", Kind.TEXT),
                    new SqlParam("p_connection_type", Kind.TEXT),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("create-source-object", binding("mdm_api.create_source_object",
                    new SqlParam("p_source_system_id", Kind.UUID),
                    new SqlParam("p_name", Kind.TEXT),
                    new SqlParam("p_columns", Kind.JSONB),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("save-mapping-version", binding("mdm_api.save_mapping_version",
                    new SqlParam("p_source_object_id", Kind.UUID),
                    new SqlParam("p_target_entity_type", Kind.TEXT),
                    new SqlParam("p_mappings", Kind.JSONB),
                    new SqlParam("p_checksum", Kind.TEXT),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("activate-mapping-version", binding("mdm_api.activate_mapping_version",
                    new SqlParam("p_mapping_version_id", Kind.UUID),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("save-source-transport", binding("mdm_api.save_source_transport",
                    new SqlParam("p_source_system_id", Kind.UUID),
                    new SqlParam("p_transport_config", Kind.JSONB),
                    new SqlParam("p_schedule_seconds", Kind.INTEGER),
                    new SqlParam("p_freshness_expected_seconds", Kind.INTEGER),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("enqueue-connector-run", binding("mdm_api.enqueue_connector_run",
                    new SqlParam("p_source_object_id", Kind.UUID),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("save-connector-profile", binding("mdm_api.save_connector_profile",
                    new SqlParam("p_source_object_id", Kind.UUID),
                    new SqlParam("p_profile", Kind.JSONB),
                    new SqlParam("p_drift", Kind.JSONB),
                    new SqlParam("p_reason", Kind.TEXT))),
            // W5 (proposed pgvector stack): persist the current embedding of a source record.
            Map.entry("upsert-embedding", binding("mdm_api.upsert_embedding",
                    new SqlParam("p_source_record_id", Kind.UUID),
                    new SqlParam("p_source_record_version_id", Kind.UUID),
                    new SqlParam("p_model_id", Kind.TEXT),
                    new SqlParam("p_model_version", Kind.BIGINT),
                    new SqlParam("p_vector", Kind.JSONB))),
            Map.entry("create-mastering-policy-draft", binding("mdm_api.create_mastering_policy_draft",
                    new SqlParam("p_domain", Kind.TEXT),
                    new SqlParam("p_entity_type", Kind.TEXT),
                    new SqlParam("p_component_versions", Kind.JSONB),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("publish-mastering-policy-version", binding("mdm_api.publish_mastering_policy_version",
                    new SqlParam("p_policy_id", Kind.UUID),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("reapply-mastering-policy", binding("mdm_api.reapply_mastering_policy",
                    new SqlParam("p_policy_id", Kind.UUID),
                    new SqlParam("p_reason", Kind.TEXT))),
            // Consumer Delivery (V0024): publication withdrawal + consumer/subscription/projection
            // registry + consistent-cut snapshot build. All postgres-owned SECURITY DEFINER.
            Map.entry("approve-withdrawal", binding("mdm_api.approve_withdrawal",
                    new SqlParam("p_master_entity_id", Kind.UUID),
                    new SqlParam("p_approver_role", Kind.TEXT),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("execute-withdrawal", binding("mdm_api.execute_withdrawal",
                    new SqlParam("p_master_entity_id", Kind.UUID),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("register-consumer", binding("mdm_api.register_consumer",
                    new SqlParam("p_iss", Kind.TEXT),
                    new SqlParam("p_sub", Kind.TEXT),
                    new SqlParam("p_azp", Kind.TEXT),
                    new SqlParam("p_display_name", Kind.TEXT))),
            Map.entry("rebind-consumer", binding("mdm_api.rebind_consumer",
                    new SqlParam("p_consumer_id", Kind.UUID),
                    new SqlParam("p_iss", Kind.TEXT),
                    new SqlParam("p_sub", Kind.TEXT),
                    new SqlParam("p_azp", Kind.TEXT))),
            Map.entry("register-subscription", binding("mdm_api.register_subscription",
                    new SqlParam("p_consumer_id", Kind.UUID),
                    new SqlParam("p_entity_type", Kind.TEXT),
                    new SqlParam("p_target_freshness_seconds", Kind.INTEGER),
                    new SqlParam("p_field_allowlist", Kind.JSONB))),
            Map.entry("set-projection", binding("mdm_api.set_projection",
                    new SqlParam("p_subscription_id", Kind.UUID),
                    new SqlParam("p_field_allowlist", Kind.JSONB),
                    new SqlParam("p_contract_revision", Kind.INTEGER))),
            // W7 V0071: enriched snapshot (links = {id, display}, hierarchy = parent + path).
            Map.entry("build-delivery-snapshot", binding("mdm_api.build_delivery_snapshot_v2",
                    new SqlParam("p_consumer_id", Kind.UUID),
                    new SqlParam("p_subscription_id", Kind.UUID))),
            // Consumer Delivery acknowledgement (V0029, P3-I3-S2 correction): append-only
            // install-outcome ledger entry. p_consumer_id is the caller's CANONICAL consumer id
            // (the controller resolved it from the verified iss+sub); the function authorizes the
            // ack PRIMARILY by v_sub.consumer_id = p_consumer_id (exact identity), closing the
            // same-sub/different-iss bypass a sub-only check allowed. Order matches the V0029 SQL
            // signature: p_consumer_id then p_snapshot_id.
            Map.entry("record-delivery-ack", binding("mdm_api.record_delivery_ack",
                    new SqlParam("p_consumer_id", Kind.UUID),
                    new SqlParam("p_snapshot_id", Kind.UUID),
                    new SqlParam("p_outcome", Kind.TEXT),
                    new SqlParam("p_error_code", Kind.TEXT),
                    new SqlParam("p_error_message", Kind.TEXT))),
            // Managed push delivery channels (V0058/V0059): operator-configured channel
            // configuration and manual/scheduled push enqueueing.
            Map.entry("save-delivery-channel", binding("mdm_api.save_delivery_channel",
                    new SqlParam("p_subscription_id", Kind.UUID),
                    new SqlParam("p_channel_type", Kind.TEXT),
                    new SqlParam("p_transport_config", Kind.JSONB),
                    new SqlParam("p_format", Kind.TEXT),
                    new SqlParam("p_reason", Kind.TEXT))),
            Map.entry("enqueue-delivery-push", binding("mdm_api.enqueue_delivery_push",
                    new SqlParam("p_subscription_id", Kind.UUID),
                    new SqlParam("p_reason", Kind.TEXT)))
    );

    private FunctionRegistry() {
    }

    public static FunctionBinding forOperation(String operation) {
        var binding = BINDINGS.get(operation);
        if (binding == null) throw new IllegalArgumentException("No SQL binding for operation: " + operation);
        return binding;
    }

    private static FunctionBinding binding(String function, SqlParam... specific) {
        var params = new java.util.ArrayList<>(CONTEXT_PREFIX);
        params.addAll(List.of(specific));
        return new FunctionBinding(function, List.copyOf(params));
    }
}
