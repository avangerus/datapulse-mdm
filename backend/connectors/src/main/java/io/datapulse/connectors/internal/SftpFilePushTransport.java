package io.datapulse.connectors.internal;

import io.datapulse.connectors.api.FilePushRequest;
import io.datapulse.connectors.api.FilePushTransport;
import io.datapulse.connectors.api.PullException;
import java.io.ByteArrayInputStream;
import java.lang.reflect.InvocationTargetException;

/**
 * Outbound SFTP file push. JSch is loaded reflectively exactly like the pull transport; the
 * remote path is written atomically by the server from the supplied byte stream.
 */
public final class SftpFilePushTransport implements FilePushTransport {

    private static final String JSCH = "com.jcraft.jsch.JSch";

    @Override
    public void push(FilePushRequest request) throws PullException {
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
            channelClass.getMethod("put", java.io.InputStream.class, String.class)
                    .invoke(channel, new ByteArrayInputStream(request.content()), request.remotePath());
        } catch (Exception exception) {
            var cause = exception instanceof InvocationTargetException invocation
                    && invocation.getCause() != null ? invocation.getCause() : exception;
            throw new PullException("SFTP push failed: " + cause, cause);
        } finally {
            if (channel != null) {
                try {
                    channel.getClass().getMethod("disconnect").invoke(channel);
                } catch (Exception ignored) {
                    // best-effort cleanup
                }
            }
            if (session != null) {
                try {
                    session.getClass().getMethod("disconnect").invoke(session);
                } catch (Exception ignored) {
                    // best-effort cleanup
                }
            }
        }
    }
}
