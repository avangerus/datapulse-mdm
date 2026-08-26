package io.datapulse.connectors.internal;

import io.datapulse.connectors.api.PullException;
import io.datapulse.connectors.api.PullResult;
import io.datapulse.connectors.api.S3FilePullRequest;
import io.datapulse.connectors.api.S3PullTransport;
import java.io.InputStream;
import java.lang.reflect.InvocationTargetException;

/**
 * S3-compatible object pull transport backed by the MinIO Java SDK. The SDK is loaded
 * reflectively so this module's JPMS descriptor stays independent of its transitive automatic
 * modules; the dependency is runtime-only. The object stream is parsed through
 * {@link RowParsers} and the client is closed together with the result.
 */
public final class S3FilePullTransport implements S3PullTransport {

    private static final String MINIO_CLIENT = "io.minio.MinioClient";
    private static final String GET_OBJECT_ARGS = "io.minio.GetObjectArgs";

    @Override
    public PullResult pull(S3FilePullRequest request) throws PullException {
        Object client = null;
        try {
            var clientClass = Class.forName(MINIO_CLIENT);
            var builder = clientClass.getMethod("builder").invoke(null);
            var builderClass = builder.getClass();
            builderClass.getMethod("endpoint", String.class).invoke(builder, request.endpoint());
            builderClass.getMethod("credentials", String.class, String.class)
                    .invoke(builder, request.accessKey(), request.secretKey());
            builderClass.getMethod("region", String.class).invoke(builder, request.region());
            client = builderClass.getMethod("build").invoke(builder);
            var argsClass = Class.forName(GET_OBJECT_ARGS);
            var argsBuilder = argsClass.getMethod("builder").invoke(null);
            var argsBuilderClass = argsBuilder.getClass();
            argsBuilderClass.getMethod("bucket", String.class).invoke(argsBuilder, request.bucket());
            argsBuilderClass.getMethod("object", String.class).invoke(argsBuilder, request.objectKey());
            var args = argsBuilderClass.getMethod("build").invoke(argsBuilder);
            var input = (InputStream) clientClass.getMethod("getObject", argsClass).invoke(client, args);
            return new S3ClosingResult(RowParsers.open(input, request.content()), client);
        } catch (Throwable throwable) {
            if (client instanceof AutoCloseable closeable) {
                try {
                    closeable.close();
                } catch (Exception ignored) {
                    // best-effort cleanup on open failure
                }
            }
            var cause = throwable instanceof InvocationTargetException invocation
                    && invocation.getCause() != null ? invocation.getCause() : throwable;
            throw new PullException("S3 pull failed: " + cause, cause);
        }
    }

    private record S3ClosingResult(PullResult delegate, Object client) implements PullResult {
        @Override
        public boolean next() throws PullException {
            return delegate.next();
        }

        @Override
        public io.datapulse.connectors.api.PullRow current() {
            return delegate.current();
        }

        @Override
        public void close() throws PullException {
            try {
                delegate.close();
            } finally {
                if (client instanceof AutoCloseable closeable) {
                    try {
                        closeable.close();
                    } catch (Exception exception) {
                        throw new PullException("S3 close failed: " + exception, exception);
                    }
                }
            }
        }
    }
}
