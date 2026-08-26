package io.datapulse.delivery.api;

import java.util.List;

public final class ConsumerNames {

    public static final String MATCHING = "matching";
    public static final String GOLDEN = "golden";
    public static final String PUBLICATION = "publication";
    public static final String CONNECTOR_PULL = "connector-pull";
    public static final String DELIVERY_PUSH = "delivery-push";

    private ConsumerNames() {
    }

    public static List<String> all() {
        return List.of(MATCHING, GOLDEN, PUBLICATION, CONNECTOR_PULL, DELIVERY_PUSH);
    }
}
