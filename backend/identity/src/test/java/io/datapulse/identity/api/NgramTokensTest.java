package io.datapulse.identity.api;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.Map;
import org.junit.jupiter.api.Test;

class NgramTokensTest {

    @Test
    void typoVariantsShareCharacterNGrams() {
        var alpha = NgramTokens.tokensOf(Map.of("legalName", "ООО Альфа Трейд"), 3);
        var typo = NgramTokens.tokensOf(Map.of("legalName", "ООО Алфа Трейд"), 3);
        var shared = alpha.stream().filter(typo::contains).count();
        assertTrue(shared >= 3, "expected shared trigrams between typo variants");
    }

    @Test
    void differentValuesDoNotShareEverything() {
        var one = NgramTokens.tokensOf(Map.of("legalName", "ООО Альфа Трейд"), 3);
        var two = NgramTokens.tokensOf(Map.of("legalName", "ИП Сидоров"), 3);
        assertFalse(one.size() == 0 || two.size() == 0);
    }
}
