package io.datapulse.connectors.internal;

import io.datapulse.connectors.api.PullException;
import io.datapulse.connectors.api.S3PushRequest;
import io.datapulse.connectors.api.S3PushTransport;
import java.io.ByteArrayInputStream;
import java.lang.reflect.InvocationTargetException;

/**
 * Outbound S3-compatible object push backed by the MinIO Java SDK (reflective, like the pull
 * transport). The object is written from the supplied byte stream with a known length.
 */
public final class S3FilePushTransport implements S3PushTransport {

    private static final String MINIO_CLIENT = "io.minio.MinioClient";
    private static final String PUT_OBJECT_ARGS = "io.minio.PutObjectArgs";

    @Override
    public void push(S3PushRequest request) throws PullException {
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
            var argsClass = Class.forName(PUT_OBJECT_ARGS);
            var argsBuilder = argsClass.getMethod("builder").invoke(null);
            var argsBuilderClass = argsBuilder.getClass();
            argsBuilderClass.getMethod("bucket", String.class).invoke(argsBuilder, request.bucket());
            argsBuilderClass.getMethod("object", String.class).invoke(argsBuilder, request.objectKey());
            argsBuilderClass.getMethod("contentType", String.class).invoke(argsBuilder, request.contentType());
            argsBuilderClass.getMethod("stream", java.io.InputStream.class, long.class, long.class)
                    .invoke(argsBuilder, new ByteArrayInputStream(request.content()), (long) request.content().length, -1L);
            var args = argsBuilderClass.getMethod("build").invoke(argsBuilder);
            clientClass.getMethod("putObject", argsClass).invoke(client, args);
        } catch (Throwable throwable) {
            var cause = throwable instanceof InvocationTargetException invocation
                    && invocation.getCause() != null ? invocation.getCause() : throwable;
            throw new PullException("S3 push failed: " + cause, cause);
        } finally {
            if (client instanceof AutoCloseable closeable) {
                try {
                    closeable.close();
                } catch (Exception ignored) {
                    // best-effort cleanup
                }
            }
        }
    }
}
