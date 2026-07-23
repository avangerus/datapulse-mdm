package io.datapulse.integrations.internal;

import io.datapulse.integrations.api.ReachabilityProbe;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;

public final class HttpReachabilityProbe implements ReachabilityProbe {

    private final HttpClient client;
    private final Duration timeout;

    public HttpReachabilityProbe(Duration timeout) {
        this.timeout = timeout;
        this.client = HttpClient.newBuilder().connectTimeout(timeout).build();
    }

    @Override
    public boolean isReachable(String url) {
        try {
            var request = HttpRequest.newBuilder(URI.create(url)).timeout(timeout).GET().build();
            var response = client.send(request, HttpResponse.BodyHandlers.discarding());
            return response.statusCode() >= 200 && response.statusCode() < 400;
        } catch (InterruptedException exception) {
            Thread.currentThread().interrupt();
            return false;
        } catch (Exception exception) {
            return false;
        }
    }
}
