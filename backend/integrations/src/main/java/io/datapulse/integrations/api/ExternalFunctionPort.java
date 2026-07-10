package io.datapulse.integrations.api;

import io.datapulse.kernel.TenantId;
import java.time.Duration;
import java.util.Map;
import java.util.concurrent.CompletionStage;

public interface ExternalFunctionPort {
    CompletionStage<ExplainedResult> invoke(Invocation invocation);

    record Invocation(TenantId tenantId, String function, String version, String idempotencyKey, Duration timeout, Map<String, Object> input) {}
    record ExplainedResult(boolean success, Map<String, Object> output, String explanation, String functionVersion) {}
}

