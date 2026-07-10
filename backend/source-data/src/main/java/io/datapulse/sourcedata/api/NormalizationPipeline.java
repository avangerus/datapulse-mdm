package io.datapulse.sourcedata.api;

import io.datapulse.controlplane.api.EntityModel;
import io.datapulse.kernel.CanonicalJson;
import io.datapulse.kernel.Digests;
import io.datapulse.sourcedata.internal.DefaultNormalizer;
import io.datapulse.sourcedata.internal.EmailNormalizer;
import io.datapulse.sourcedata.internal.LegalNameNormalizer;
import io.datapulse.sourcedata.internal.PersonNameNormalizer;
import io.datapulse.sourcedata.internal.PhoneNormalizer;
import io.datapulse.sourcedata.internal.TaxIdNormalizer;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

public final class NormalizationPipeline {

    private static final Normalizer DEFAULT_NORMALIZER = new DefaultNormalizer();
    private static final Normalizer EMAIL_NORMALIZER = new EmailNormalizer();
    private static final Normalizer PHONE_NORMALIZER = new PhoneNormalizer();
    private static final Normalizer TAX_ID_NORMALIZER = new TaxIdNormalizer();
    private static final Normalizer PERSON_NAME_NORMALIZER = new PersonNameNormalizer();
    private static final Normalizer LEGAL_NAME_NORMALIZER = new LegalNameNormalizer();

    private NormalizationPipeline() {
    }

    public static NormalizedRecord normalize(EntityModel model, Map<String, Object> originalPayload) {
        var normalizedPayload = new LinkedHashMap<String, Object>();
        for (var entry : originalPayload.entrySet()) {
            var normalizer = model.hasAttribute(entry.getKey()) ? forAttribute(entry.getKey()) : DEFAULT_NORMALIZER;
            var normalizedValue = normalizeValue(entry.getValue(), normalizer);
            if (normalizedValue != null) {
                normalizedPayload.put(entry.getKey(), normalizedValue);
            }
        }
        var checksum = Digests.sha256Hex(CanonicalJson.write(normalizedPayload));
        return new NormalizedRecord(normalizedPayload, checksum);
    }

    public static Normalizer forAttribute(String attributeName) {
        var lowered = attributeName.toLowerCase(Locale.ROOT);
        if (lowered.contains("legalname")) return LEGAL_NAME_NORMALIZER;
        if (lowered.contains("email")) return EMAIL_NORMALIZER;
        if (lowered.contains("phone")) return PHONE_NORMALIZER;
        if (lowered.contains("taxid") || lowered.contains("registrationnumber")) return TAX_ID_NORMALIZER;
        if (lowered.contains("name")) return PERSON_NAME_NORMALIZER;
        return DEFAULT_NORMALIZER;
    }

    private static Object normalizeValue(Object value, Normalizer normalizer) {
        return switch (value) {
            case null -> null;
            case Map<?, ?> map -> normalizeMap(map);
            case List<?> list -> normalizeList(list);
            default -> normalizer.normalize(value);
        };
    }

    private static Map<String, Object> normalizeMap(Map<?, ?> map) {
        var result = new LinkedHashMap<String, Object>();
        for (var entry : map.entrySet()) {
            var normalizedValue = normalizeValue(entry.getValue(), DEFAULT_NORMALIZER);
            if (normalizedValue != null) {
                result.put(String.valueOf(entry.getKey()), normalizedValue);
            }
        }
        return result;
    }

    private static List<Object> normalizeList(List<?> list) {
        var result = new ArrayList<Object>(list.size());
        for (var item : list) {
            var normalizedValue = normalizeValue(item, DEFAULT_NORMALIZER);
            if (normalizedValue != null) {
                result.add(normalizedValue);
            }
        }
        return result;
    }
}
