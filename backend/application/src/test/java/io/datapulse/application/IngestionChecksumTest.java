package io.datapulse.application;

import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import io.datapulse.application.service.CommandGateway;
import io.datapulse.application.service.IngestionService;
import io.datapulse.application.service.ModelService;
import io.datapulse.kernel.CanonicalJson;
import io.datapulse.kernel.CommandContext;
import io.datapulse.kernel.Digests;
import io.datapulse.kernel.TenantId;
import java.time.Instant;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import org.junit.jupiter.api.Test;

final class IngestionChecksumTest {

    private static CommandContext context() {
        return new CommandContext(new TenantId(UUID.randomUUID()), "ingest-worker", UUID.randomUUID(), UUID.randomUUID(), Instant.now());
    }

    @Test
    void matchingCanonicalChecksumAllowsAppend() {
        var gateway = mock(CommandGateway.class);
        var models = mock(ModelService.class);
        when(gateway.execute(any())).thenReturn(UUID.randomUUID());
        when(models.publishedModel(any(), any())).thenReturn(Optional.empty());

        var payload = Map.<String, Object>of("legalName", "ООО Альфа", "taxId", "7707083893");
        var checksum = Digests.sha256Hex(CanonicalJson.write(payload));

        var service = new IngestionService(gateway, models);
        service.appendSourceRecord(context(), UUID.randomUUID(), null, "erp", "supplier", "EXT-1", 1, payload, checksum);

        verify(gateway).execute(any());
    }

    @Test
    void mismatchedChecksumRejectsBeforeReachingTheGateway() {
        var gateway = mock(CommandGateway.class);
        var models = mock(ModelService.class);

        var payload = Map.<String, Object>of("legalName", "ООО Альфа", "taxId", "7707083893");
        var wrongChecksum = "a".repeat(64);

        var service = new IngestionService(gateway, models);
        var exception = assertThrows(IllegalArgumentException.class, () -> service.appendSourceRecord(
                context(), UUID.randomUUID(), null, "erp", "supplier", "EXT-1", 1, payload, wrongChecksum));

        assertTrue(exception.getMessage().contains("checksum mismatch"));
        verify(gateway, never()).execute(any());
        verifyNoInteractions(models);
    }
}
