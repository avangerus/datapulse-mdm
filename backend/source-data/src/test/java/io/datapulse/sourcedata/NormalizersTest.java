package io.datapulse.sourcedata;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;

import io.datapulse.sourcedata.api.NormalizationPipeline;
import org.junit.jupiter.api.Test;

final class NormalizersTest {

    @Test
    void defaultNormalizerTrimsAndCollapsesWhitespace() {
        var normalizer = NormalizationPipeline.forAttribute("unrelatedField");
        assertEquals("hello world", normalizer.normalize("  hello   world  "));
        assertNull(normalizer.normalize("   "));
        assertNull(normalizer.normalize(""));
        assertEquals(123, normalizer.normalize(123));
        assertNull(normalizer.normalize(null));
    }

    @Test
    void emailNormalizerTrimsAndLowercases() {
        var normalizer = NormalizationPipeline.forAttribute("contactEmail");
        assertEquals("user@mail.ru", normalizer.normalize("  User@Mail.RU "));
        assertNull(normalizer.normalize("   "));
        assertEquals(42, normalizer.normalize(42));
    }

    @Test
    void phoneNormalizerRewritesLeadingEightAndAddsPlus() {
        var normalizer = NormalizationPipeline.forAttribute("contactPhone");
        assertEquals("+79991234567", normalizer.normalize("8 (999) 123-45-67"));
        assertEquals("+79991234567", normalizer.normalize("+7 999 123 45 67"));
        assertNull(normalizer.normalize("123"));
        assertNull(normalizer.normalize(""));
    }

    @Test
    void taxIdNormalizerKeepsOnlyDigits() {
        var normalizer = NormalizationPipeline.forAttribute("taxId");
        assertEquals("7707083893", normalizer.normalize("77 07 083893"));
        assertNull(normalizer.normalize(""));
        assertNull(normalizer.normalize("   "));
    }

    @Test
    void taxIdNormalizerAlsoAppliesToRegistrationNumber() {
        var normalizer = NormalizationPipeline.forAttribute("registrationNumber");
        assertEquals("1027700132195", normalizer.normalize("1027700132195"));
    }

    @Test
    void personNameNormalizerLowercasesAndDropsPunctuation() {
        var normalizer = NormalizationPipeline.forAttribute("contactName");
        assertEquals("иванов иван иванович", normalizer.normalize("  Иванов, Иван  Иванович. "));
        assertNull(normalizer.normalize("   "));
    }

    @Test
    void legalNameNormalizerStripsQuotesAndLegalForms() {
        var normalizer = NormalizationPipeline.forAttribute("legalName");
        assertEquals("альфа трейд", normalizer.normalize("ООО «Альфа-Трейд»"));
        assertEquals("global trade", normalizer.normalize("Ltd. Global Trade, Inc."));
        assertNull(normalizer.normalize("   "));
    }

    @Test
    void nonStringValuesPassThroughUnchanged() {
        var email = NormalizationPipeline.forAttribute("contactEmail");
        var phone = NormalizationPipeline.forAttribute("contactPhone");
        var taxId = NormalizationPipeline.forAttribute("taxId");
        var legalName = NormalizationPipeline.forAttribute("legalName");
        var personName = NormalizationPipeline.forAttribute("contactName");
        assertEquals(7, email.normalize(7));
        assertEquals(7, phone.normalize(7));
        assertEquals(7, taxId.normalize(7));
        assertEquals(7, legalName.normalize(7));
        assertEquals(7, personName.normalize(7));
    }
}
