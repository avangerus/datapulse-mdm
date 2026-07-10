package io.datapulse.identity.api;

import io.datapulse.controlplane.api.EntityModel;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.Set;
import java.util.StringJoiner;

public final class BlockingKeyExtractor {

    private BlockingKeyExtractor() {
    }

    public static Set<String> blockingKeys(EntityModel model, Map<String, Object> normalizedPayload) {
        var keys = new LinkedHashSet<String>();
        for (var block : model.matching().blockingKeys()) {
            var joiner = new StringJoiner("&");
            var complete = true;
            for (var field : block) {
                var value = normalizedPayload.get(field);
                if (value == null || String.valueOf(value).isBlank()) {
                    complete = false;
                    break;
                }
                joiner.add(field + "=" + value);
            }
            if (complete) keys.add(joiner.toString());
        }
        return keys;
    }
}
