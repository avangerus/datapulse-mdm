package io.datapulse.connectors.internal;

import io.datapulse.connectors.api.PullException;
import io.datapulse.connectors.api.PullResult;
import io.datapulse.connectors.api.SmbFilePullRequest;
import io.datapulse.connectors.api.SmbPullTransport;
import java.io.InputStream;
import java.lang.reflect.InvocationTargetException;
import java.util.EnumSet;

/**
 * SMB/CIFS file pull transport backed by SMBJ. The library is loaded reflectively so this
 * module's JPMS descriptor stays independent of its transitive automatic modules; the
 * dependency is runtime-only. The remote file stream is parsed through {@link RowParsers}
 * and the whole SMB stack is closed together with the result.
 */
public final class SmbFilePullTransport implements SmbPullTransport {

    private static final String SMB_CLIENT = "com.hierynomus.smbj.SMBClient";
    private static final String AUTH_CONTEXT = "com.hierynomus.smbj.auth.AuthenticationContext";
    private static final String DISK_SHARE = "com.hierynomus.smbj.share.DiskShare";
    private static final String ACCESS_MASK = "com.hierynomus.msdtyp.AccessMask";
    private static final String SHARE_ACCESS = "com.hierynomus.mssmb2.SMB2ShareAccess";
    private static final String CREATE_OPTIONS = "com.hierynomus.mssmb2.SMB2CreateOptions";
    private static final String CREATE_DISPOSITION = "com.hierynomus.mssmb2.SMB2CreateDisposition";

    @Override
    public PullResult pull(SmbFilePullRequest request) throws PullException {
        Object client = null;
        Object connection = null;
        Object session = null;
        Object share = null;
        Object file = null;
        try {
            var clientClass = Class.forName(SMB_CLIENT);
            client = clientClass.getConstructor().newInstance();
            connection = clientClass.getMethod("connect", String.class, int.class)
                    .invoke(client, request.host(), request.port());
            var connectionClass = connection.getClass();
            var authClass = Class.forName(AUTH_CONTEXT);
            var auth = authClass.getConstructor(String.class, char[].class, String.class)
                    .newInstance(request.username(), request.password().toCharArray(), null);
            session = connectionClass.getMethod("authenticate", authClass).invoke(connection, auth);
            share = session.getClass().getMethod("connectShare", String.class)
                    .invoke(session, request.share());
            if (!DISK_SHARE.equals(share.getClass().getName())) {
                throw new IllegalStateException("share is not a disk share");
            }
            var diskShareClass = Class.forName(DISK_SHARE);
            var accessMaskClass = Class.forName(ACCESS_MASK);
            var shareAccessClass = Class.forName(SHARE_ACCESS);
            var createOptionsClass = Class.forName(CREATE_OPTIONS);
            var createDispositionClass = Class.forName(CREATE_DISPOSITION);
            var accessMask = enumSet(accessMaskClass, "GENERIC_READ");
            var shareAccess = enumSet(shareAccessClass, "FILE_SHARE_READ");
            var createOptions = enumSet(createOptionsClass, "FILE_NON_DIRECTORY_FILE");
            var disposition = enumValue(createDispositionClass, "FILE_OPEN");
            file = diskShareClass.getMethod(
                            "openFile", String.class, java.util.Set.class, java.util.Set.class,
                            java.util.Set.class, createDispositionClass, java.util.Set.class)
                    .invoke(share, request.remotePath(), accessMask, null, shareAccess, disposition, createOptions);
            var input = (InputStream) file.getClass().getMethod("getInputStream").invoke(file);
            return new SmbClosingResult(RowParsers.open(input, request.content()),
                    new Object[]{client, connection, session, share, file});
        } catch (Throwable throwable) {
            closeQuietly(file, share, session, connection, client);
            var cause = throwable instanceof InvocationTargetException invocation
                    && invocation.getCause() != null ? invocation.getCause() : throwable;
            throw new PullException("SMB pull failed: " + cause, cause);
        }
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    private static EnumSet<?> enumSet(Class<?> enumClass, String name) {
        return EnumSet.of((Enum) enumValue(enumClass, name));
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    private static Object enumValue(Class<?> enumClass, String name) {
        return Enum.valueOf((Class<? extends Enum>) enumClass, name);
    }

    private static void closeQuietly(Object... closeables) {
        for (int index = closeables.length - 1; index >= 0; index--) {
            var closeable = closeables[index];
            if (closeable instanceof AutoCloseable autoCloseable) {
                try {
                    autoCloseable.close();
                } catch (Exception ignored) {
                    // best-effort cleanup on open failure
                }
            }
        }
    }

    private record SmbClosingResult(PullResult delegate, Object[] stack) implements PullResult {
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
                    for (int index = stack.length - 1; index >= 0; index--) {
                        var closeable = stack[index];
                        if (closeable instanceof AutoCloseable autoCloseable) {
                            autoCloseable.close();
                        }
                    }
                } catch (Exception exception) {
                    throw new PullException("SMB close failed: " + exception, exception);
                }
            }
        }
    }
}
