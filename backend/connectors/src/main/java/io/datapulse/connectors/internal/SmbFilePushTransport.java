package io.datapulse.connectors.internal;

import io.datapulse.connectors.api.PullException;
import io.datapulse.connectors.api.SmbFilePushRequest;
import io.datapulse.connectors.api.SmbPushTransport;
import java.io.OutputStream;
import java.lang.reflect.InvocationTargetException;
import java.util.EnumSet;

/**
 * Outbound SMB/CIFS file push backed by SMBJ, loaded reflectively exactly like the pull
 * transport so the JPMS descriptor stays stable. The file is overwritten atomically by the
 * server from the supplied byte stream; the whole SMB stack is closed after the write.
 */
public final class SmbFilePushTransport implements SmbPushTransport {

    private static final String SMB_CLIENT = "com.hierynomus.smbj.SMBClient";
    private static final String AUTH_CONTEXT = "com.hierynomus.smbj.auth.AuthenticationContext";
    private static final String DISK_SHARE = "com.hierynomus.smbj.share.DiskShare";
    private static final String ACCESS_MASK = "com.hierynomus.msdtyp.AccessMask";
    private static final String SHARE_ACCESS = "com.hierynomus.mssmb2.SMB2ShareAccess";
    private static final String CREATE_OPTIONS = "com.hierynomus.mssmb2.SMB2CreateOptions";
    private static final String CREATE_DISPOSITION = "com.hierynomus.mssmb2.SMB2CreateDisposition";

    @Override
    public void push(SmbFilePushRequest request) throws PullException {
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
            var accessMask = enumSet(accessMaskClass, "GENERIC_WRITE");
            var shareAccess = enumSet(shareAccessClass, "FILE_SHARE_READ", "FILE_SHARE_WRITE");
            var createOptions = enumSet(createOptionsClass, "FILE_NON_DIRECTORY_FILE");
            var disposition = enumValue(createDispositionClass, "FILE_OVERWRITE_IF");
            file = diskShareClass.getMethod(
                            "openFile", String.class, java.util.Set.class, java.util.Set.class,
                            java.util.Set.class, createDispositionClass, java.util.Set.class)
                    .invoke(share, request.remotePath(), accessMask, null, shareAccess, disposition, createOptions);
            var output = (OutputStream) file.getClass().getMethod("getOutputStream").invoke(file);
            try (output) {
                output.write(request.content());
            }
        } catch (Throwable throwable) {
            var cause = throwable instanceof InvocationTargetException invocation
                    && invocation.getCause() != null ? invocation.getCause() : throwable;
            throw new PullException("SMB push failed: " + cause, cause);
        } finally {
            closeQuietly(file, share, session, connection, client);
        }
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    private static EnumSet<?> enumSet(Class<?> enumClass, String... names) {
        var set = EnumSet.noneOf((Class<? extends Enum>) enumClass);
        for (var name : names) {
            set.add((Enum) enumValue(enumClass, name));
        }
        return set;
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
                    // best-effort cleanup
                }
            }
        }
    }
}
