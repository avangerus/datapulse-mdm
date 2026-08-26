package io.datapulse.connectors.internal;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.datapulse.connectors.api.PullException;
import io.datapulse.connectors.api.PullResult;
import io.datapulse.connectors.api.RestPullRequest;
import io.datapulse.connectors.api.RestPullTransport;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;

/**
 * Universal REST poll transport: GET with a Bearer token resolved from a secret reference, then
 * the JSON array of objects is streamed through the same row source as file JSON. When
 * {@code nextPagePath} is configured, the transport follows the returned next-page URL until it
 * is absent, bounded by a page count and a total byte cap. HTTP is allowed for local staging;
 * production should use HTTPS.
 */
public final class RestPullTransportImpl implements RestPullTransport {

    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final int MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
    private static final int MAX_PAGES = 1000;
    private static final long MAX_TOTAL_BYTES = 256L * 1024 * 1024;

    private final HttpClient client = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(15))
            .followRedirects(HttpClient.Redirect.NORMAL)
            .build();

    @Override
    public PullResult pull(RestPullRequest request) throws PullException {
        return new Pager(client, request).open();
    }

    private static final class Pager {
        private final HttpClient client;
        private final RestPullRequest request;
        private String currentUrl;
        private int pagesFetched;
        private long totalBytes;
        private JsonArrayRowSource current;

        private Pager(HttpClient client, RestPullRequest request) {
            this.client = client;
            this.request = request;
            this.currentUrl = request.url();
        }

        private PullResult open() throws PullException {
            if (!fetchNext()) {
                throw new PullException("REST poll returned no JSON array");
            }
            return new PagedResult(this);
        }

        private boolean fetchNext() throws PullException {
            if (currentUrl == null) {
                return false;
            }
            if (pagesFetched >= MAX_PAGES) {
                throw new PullException("REST poll exceeded " + MAX_PAGES + " pages");
            }
            var page = fetch(currentUrl);
            pagesFetched++;
            current = new JsonArrayRowSource(new ByteArrayInputStream(page.arrayBytes()));
            currentUrl = page.nextUrl();
            return true;
        }

        private Page fetch(String url) throws PullException {
            try {
                var httpRequest = HttpRequest.newBuilder(URI.create(url))
                        .timeout(Duration.ofSeconds(60))
                        .header("Accept", "application/json")
                        .header("Authorization", "Bearer " + request.secret())
                        .GET()
                        .build();
                var response = client.send(httpRequest, HttpResponse.BodyHandlers.ofByteArray());
                if (response.statusCode() < 200 || response.statusCode() >= 300) {
                    throw new PullException("REST poll failed: HTTP " + response.statusCode());
                }
                var bytes = response.body();
                if (bytes.length > MAX_RESPONSE_BYTES) {
                    throw new PullException("REST poll response exceeds " + MAX_RESPONSE_BYTES + " bytes");
                }
                totalBytes += bytes.length;
                if (totalBytes > MAX_TOTAL_BYTES) {
                    throw new PullException("REST poll total exceeds " + MAX_TOTAL_BYTES + " bytes");
                }
                var root = MAPPER.readTree(bytes);
                var array = resolvePath(root, request.arrayPath());
                if (array == null || !array.isArray()) {
                    throw new PullException("REST poll response does not contain the expected JSON array");
                }
                var nextUrl = resolveNextUrl(url, root);
                return new Page(MAPPER.writeValueAsBytes(array), nextUrl);
            } catch (PullException exception) {
                throw exception;
            } catch (IOException | InterruptedException exception) {
                if (exception instanceof InterruptedException) {
                    Thread.currentThread().interrupt();
                }
                throw new PullException("REST poll failed: " + exception.getMessage(), exception);
            }
        }

        private String resolveNextUrl(String baseUrl, JsonNode root) throws PullException {
            if (request.nextPagePath() == null) {
                return null;
            }
            var node = resolvePath(root, request.nextPagePath());
            if (node == null || node.isNull()) {
                return null;
            }
            if (!node.isTextual() || node.asText().isBlank()) {
                throw new PullException("REST nextPagePath did not resolve to a string URL");
            }
            return URI.create(baseUrl).resolve(node.asText()).toString();
        }

        private record Page(byte[] arrayBytes, String nextUrl) {
        }
    }

    private static final class PagedResult implements PullResult {
        private final Pager pager;

        private PagedResult(Pager pager) {
            this.pager = pager;
        }

        @Override
        public boolean next() throws PullException {
            if (pager.current != null && pager.current.next()) {
                return true;
            }
            if (pager.fetchNext()) {
                return pager.current.next();
            }
            return false;
        }

        @Override
        public io.datapulse.connectors.api.PullRow current() {
            return pager.current.current();
        }

        @Override
        public void close() {
            // No transport-owned resources beyond the shared HttpClient.
        }
    }

    private static JsonNode resolvePath(JsonNode root, String path) {
        if (path == null) {
            return root;
        }
        JsonNode node = root;
        for (var segment : path.split("\\.")) {
            node = node.get(segment);
            if (node == null) {
                return null;
            }
        }
        return node;
    }
}
