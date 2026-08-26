package io.datapulse.connectors.internal;

import io.datapulse.connectors.api.FilePullRequest;
import io.datapulse.connectors.api.FilePullTransport;
import io.datapulse.connectors.api.PullException;
import io.datapulse.connectors.api.PullResult;
import java.io.InputStream;
import java.lang.reflect.InvocationTargetException;

/**
 * SFTP file pull transport. Streams the remote file with bounded memory and parses it through
 * {@link RowParsers} according to the requested format. Host-key verification is intentionally
 * disabled for the quickstart prototype; production deployments must add known_hosts verification
 * before use.
 *
 * <p>JSch is loaded reflectively so this module's JPMS descriptor does not depend on the
 * automatic-module name of the library; the dependency is runtime-only.
 */
public final class SftpFilePullTransport implements FilePullTransport {

    private static final String JSCH = "com.jcraft.jsch.JSch";

    @Override
    public PullResult pull(FilePullRequest request) throws PullException {
        Object session = null;
        Object channel = null;
        try {
            var jschClass = Class.forName(JSCH);
            var jsch = jschClass.getConstructor().newInstance();
            session = jschClass.getMethod("getSession", String.class, String.class, int.class)
                    .invoke(jsch, request.username(), request.host(), request.port());
            var sessionClass = session.getClass();
            sessionClass.getMethod("setPassword", String.class).invoke(session, request.password());
            sessionClass.getMethod("setConfig", String.class, String.class)
                    .invoke(session, "StrictHostKeyChecking", "no");
            sessionClass.getMethod("setConfig", String.class, String.class)
                    .invoke(session, "PreferredAuthentications", "password,keyboard-interactive");
            sessionClass.getMethod("connect", int.class).invoke(session, 10_000);
            channel = sessionClass.getMethod("openChannel", String.class).invoke(session, "sftp");
            var channelClass = channel.getClass();
            channelClass.getMethod("connect", int.class).invoke(channel, 10_000);
            var input = (InputStream) channelClass.getMethod("get", String.class)
                    .invoke(channel, request.remotePath());
            var result = RowParsers.open(input, request.content());
            return new ClosingResult(result, session, channel);
        } catch (Exception exception) {
            var cause = exception instanceof InvocationTargetException invocation
                    && invocation.getCause() != null ? invocation.getCause() : exception;
            throw new PullException("SFTP pull failed: " + cause, cause);
        }
    }

    private record ClosingResult(PullResult delegate, Object session, Object channel) implements PullResult {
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
                try {
                    channel.getClass().getMethod("disconnect").invoke(channel);
                    session.getClass().getMethod("disconnect").invoke(session);
                } catch (Exception exception) {
                    throw new PullException("SFTP close failed: " + exception, exception);
                }
            }
        }
    }
}
