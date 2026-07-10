package io.datapulse.application.web;

import java.util.UUID;

/**
 * Shared 202 response body for every command-accepting mutation endpoint.
 */
public record AcceptedCommand(UUID commandId, String status) {
}
