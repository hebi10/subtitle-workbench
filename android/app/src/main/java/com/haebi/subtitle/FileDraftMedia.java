package com.haebi.subtitle;

import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.res.AssetFileDescriptor;
import android.net.Uri;
import android.os.Build;
import android.os.CancellationSignal;
import android.os.Process;
import android.provider.DocumentsContract;
import android.provider.MediaStore;

import androidx.core.content.FileProvider;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.function.IntConsumer;

final class FileDraftMedia {
    static final Object ADMISSION_LOCK = new Object();
    private static final Set<String> LOCAL_ADMISSIONS = new HashSet<>();
    static final String UNREADABLE = "이 영상의 읽기 권한이 없습니다. ‘파일에서 찾기’에서 같은 영상을 다시 선택해 주세요.";
    static final String INVALID_SHARE = "공유에서 동영상 파일을 읽지 못했습니다. 갤러리나 ‘파일에서 찾기’에서 영상 한 개를 선택해 주세요.";
    private static final String PREF = "file_draft", KEY = "selection", STARTED = "job_for_selection",
            CHOICES = "choices_for_selection", PATH = "draft-media";
    private static final List<String> LANGUAGES = Arrays.asList("ko", "en", "ja", "zh", "es", "fr", "de");
    private static final long MAX_COPY_BYTES = 2L * 1024 * 1024 * 1024;
    private static final long SPACE_RESERVE = 128L * 1024 * 1024;
    private static final long ORPHAN_AGE_MS = 48L * 60 * 60 * 1000;
    private static final int READ = Intent.FLAG_GRANT_READ_URI_PERMISSION;
    private static final int MAX_URI_LENGTH = 8 * 1024;
    private final Context context;
    private final ContentResolver resolver;
    private final SharedPreferences preferences;
    private final String authority;

    FileDraftMedia(Context context) {
        this.context = context;
        resolver = context.getContentResolver();
        preferences = context.getSharedPreferences(PREF, Context.MODE_PRIVATE);
        authority = context.getPackageName() + ".draft-media";
    }

    FileDraft current() {
        try { return FileDraft.fromStorage(new JSONObject(preferences.getString(KEY, "{}"))); }
        catch (Exception invalid) { return null; }
    }

    Object bridge() throws Exception {
        FileDraft draft;
        JSONObject choices = null;
        synchronized (ADMISSION_LOCK) {
            draft = current();
            if (draft == null) return JSONObject.NULL;
            try {
                JSONObject stored = new JSONObject(preferences.getString(CHOICES, "{}"));
                if (draft.id.equals(stored.optString("draftId"))) choices = stored.optJSONObject("choices");
            } catch (JSONException ignored) { /* Keep the selected video when the saved choices are unreadable. */ }
        }
        return draft.bridge(readable(draft)).put("choices", choices);
    }

    boolean saveChoices(String id, JSONObject choices, boolean allowLocalTranslation) throws Exception {
        synchronized (ADMISSION_LOCK) {
            FileDraft draft = current();
            if (draft == null || !draft.id.equals(id)) return false;
            String mode = choices.optString("mode", "?");
            String translation = choices.optString("translation");
            String source = choices.optString("source");
            String target = choices.optString("target");
            if ("paid".equals(mode)) {
                if (!PaidSettings.supported(source, target) || !("paid".equals(translation) || "none".equals(translation)))
                    throw new IllegalArgumentException("말하는 언어와 번역할 언어를 확인해 주세요.");
            } else if (!(mode.isEmpty() || "local".equals(mode) || "personal".equals(mode))
                    || !("none".equals(translation) || "personal".equals(translation)
                    || (allowLocalTranslation && "local".equals(translation)))
                    || !("auto".equals(source) || LANGUAGES.contains(source)) || !LANGUAGES.contains(target))
                throw new IllegalArgumentException("음성 인식과 번역 선택을 확인해 주세요.");
            JSONObject allowed = new JSONObject().put("mode", mode).put("translation", translation)
                    .put("source", source).put("target", target);
            String stored = new JSONObject().put("draftId", id).put("choices", allowed).toString();
            if (!preferences.edit().putString(CHOICES, stored).commit())
                throw new IllegalArgumentException("음성 인식과 번역 선택을 저장하지 못했습니다.");
            return true;
        }
    }

    void clear(String id) {
        synchronized (ADMISSION_LOCK) {
            FileDraft current = current();
            if (current != null && current.id.equals(id)
                    && !preferences.edit().remove(KEY).remove(STARTED).remove(CHOICES).commit())
                throw new IllegalArgumentException("현재 영상 선택을 저장하지 못했습니다.");
        }
    }

    static void reserveLocal(String id) {
        synchronized (LOCAL_ADMISSIONS) {
            if (!LOCAL_ADMISSIONS.add(id))
                throw new IllegalArgumentException("이 영상은 이미 로컬 AI에서 열려 있습니다.");
        }
    }

    static void releaseLocal(String id) {
        synchronized (LOCAL_ADMISSIONS) { LOCAL_ADMISSIONS.remove(id); }
    }

    String queuedJob(String id) {
        FileDraft selected = current();
        return selected != null && selected.id.equals(id) ? preferences.getString(STARTED, "") : "";
    }

    void claim(String draftId, String jobId) {
        FileDraft selected = current();
        if (selected == null || !selected.id.equals(draftId) || !preferences.edit().putString(STARTED, jobId).commit())
            throw new IllegalArgumentException("영상 작업 시작 상태를 저장하지 못했습니다.");
    }

    private FileDraft save(FileDraft draft) throws Exception {
        FileDraft current = current();
        SharedPreferences.Editor edit = preferences.edit().putString(KEY, draft.storage().toString());
        if (current == null || !current.id.equals(draft.id)) edit.remove(STARTED).remove(CHOICES);
        if (!edit.commit())
            throw new IllegalArgumentException("선택한 영상 정보를 저장하지 못했습니다.");
        return draft;
    }

    private boolean persisted(Uri uri) {
        return resolver.getPersistedUriPermissions().stream()
                .anyMatch(grant -> grant.isReadPermission() && (uri.equals(grant.getUri())
                        || (DocumentsContract.isTreeUri(grant.getUri())
                            && uri.toString().startsWith(grant.getUri().toString() + "/document/"))));
    }

    private boolean tryPersist(Uri uri) {
        if (persisted(uri)) return true;
        try {
            resolver.takePersistableUriPermission(uri, READ);
            return true;
        } catch (SecurityException | IllegalArgumentException ignored) {
            return false;
        }
    }

    boolean readable(FileDraft draft) {
        Uri uri = Uri.parse(draft.uri);
        if (authority.equals(uri.getAuthority())) return privateCopyExists(uri);
        try {
            return persisted(uri) || context.checkUriPermission(uri, Process.myPid(), Process.myUid(), READ)
                    == PackageManager.PERMISSION_GRANTED;
        } catch (RuntimeException ignored) { return false; }
    }

    FileDraft require(String id) {
        FileDraft draft = current();
        if (draft == null || !draft.id.equals(id))
            throw new IllegalArgumentException("선택한 영상이 바뀌었습니다. 새 작업의 영상 정보를 확인해 주세요.");
        if (!readable(draft)) throw new IllegalArgumentException(UNREADABLE);
        return draft;
    }

    FileDraft select(Uri uri, boolean outsideApp) throws Exception {
        if (!isMediaUri(uri) || (outsideApp && authority.equals(uri.getAuthority())))
            throw new IllegalArgumentException(UNREADABLE);
        boolean own = authority.equals(uri.getAuthority());
        MediaChunks.Info info = new MediaChunks(context).inspect(uri);
        if (!info.hasAudio) throw new IllegalArgumentException("음성 트랙이 있는 영상·오디오를 선택해 주세요.");
        if (info.durationMs > JobStore.MAX_DURATION_MS)
            throw new IllegalArgumentException("최대 3시간(180분) 영상까지 지원합니다. 더 짧은 영상을 선택해 주세요.");
        boolean durable = own || tryPersist(uri);
        String name = info.displayName == null ? "선택한 미디어" : info.displayName.substring(0, Math.min(512, info.displayName.length()));
        synchronized (ADMISSION_LOCK) {
            FileDraft previous = current();
            String id = previous != null && previous.uri.equals(uri.toString()) ? previous.id : UUID.randomUUID().toString();
            return save(new FileDraft(id, uri.toString(), name, info.durationMs, durable));
        }
    }

    static boolean isShare(Intent intent) {
        return intent != null && (Intent.ACTION_SEND.equals(intent.getAction())
                || Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction()));
    }

    @SuppressWarnings("deprecation")
    static Uri sharedVideo(Intent intent) {
        if (!Intent.ACTION_SEND.equals(intent.getAction()) || intent.getType() == null
                || !intent.getType().startsWith("video/")) throw new IllegalArgumentException(INVALID_SHARE);
        ClipData clip = intent.getClipData();
        if (clip != null && clip.getItemCount() != 1) throw new IllegalArgumentException(INVALID_SHARE);
        Uri fromClip = clip == null ? null : clip.getItemAt(0).getUri();
        Object stream = Build.VERSION.SDK_INT >= 33 ? intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri.class)
                : intent.getParcelableExtra(Intent.EXTRA_STREAM);
        if (stream != null && !(stream instanceof Uri)) throw new IllegalArgumentException(INVALID_SHARE);
        if (fromClip != null && stream != null && !fromClip.equals(stream))
            throw new IllegalArgumentException(INVALID_SHARE);
        Uri uri = stream instanceof Uri ? (Uri) stream : fromClip;
        if (!isMediaUri(uri)) throw new IllegalArgumentException(INVALID_SHARE);
        return uri;
    }

    static Intent picker(boolean videoOnly) {
        if (videoOnly && Build.VERSION.SDK_INT >= 33)
            return new Intent(MediaStore.ACTION_PICK_IMAGES).setType("video/*");
        return documents(videoOnly);
    }

    static Intent documents(boolean videoOnly) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).setType(videoOnly ? "video/*" : "*/*")
                .addCategory(Intent.CATEGORY_OPENABLE)
                .addFlags(READ | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        if (!videoOnly) intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{"audio/*", "video/*"});
        return intent;
    }

    FileDraft copy(FileDraft draft, CancellationSignal cancellation, IntConsumer progress) throws Exception {
        File dir = directory();
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("앱 저장 공간을 열 수 없습니다.");
        Uri original = Uri.parse(draft.uri);
        File destination = new File(dir, draft.id + "-" + UUID.randomUUID() + suffix(draft.name));
        File partial = File.createTempFile("video-", ".part", dir);
        boolean saved = false;
        try (AssetFileDescriptor asset = resolver.openAssetFileDescriptor(original, "r", cancellation)) {
            if (asset == null) throw new IllegalArgumentException(UNREADABLE);
            long length = asset.getLength();
            long limit = Math.min(MAX_COPY_BYTES, dir.getUsableSpace() - SPACE_RESERVE);
            if (length > limit || limit <= 0) throw new IllegalArgumentException("동영상 사본을 만들 공간이 부족하거나 파일이 2GB를 넘습니다. ‘파일에서 찾기’를 이용해 주세요.");
            try (InputStream input = asset.createInputStream(); FileOutputStream output = new FileOutputStream(partial)) {
                cancellation.setOnCancelListener(() -> { try { input.close(); } catch (IOException ignored) { } });
                byte[] buffer = new byte[256 * 1024];
                long copied = 0;
                int last = -1, read;
                while ((read = input.read(buffer)) >= 0) {
                    cancellation.throwIfCanceled();
                    if (read == 0) continue;
                    copied += read;
                    if (copied > limit) throw new IllegalArgumentException("동영상 사본을 만들 공간이 부족하거나 파일이 2GB를 넘습니다. ‘파일에서 찾기’를 이용해 주세요.");
                    output.write(buffer, 0, read);
                    int percent = length > 0 ? (int) Math.min(100, copied * 100 / length) : -1;
                    if (percent != last) { last = percent; progress.accept(percent); }
                }
                if (copied == 0 || (length >= 0 && copied != length)) throw new IllegalArgumentException(UNREADABLE);
                output.getFD().sync();
            } finally { cancellation.setOnCancelListener(null); }
            synchronized (ADMISSION_LOCK) {
                cancellation.throwIfCanceled();
                FileDraft latest = current();
                if (latest == null || !latest.id.equals(draft.id) || !latest.uri.equals(draft.uri))
                    throw new IllegalArgumentException("선택한 영상이 바뀌었습니다. 새 작업의 영상 정보를 확인해 주세요.");
                if (!partial.renameTo(destination)) throw new IOException("동영상 사본을 저장할 수 없습니다.");
                Uri retained = FileProvider.getUriForFile(context, authority, destination);
                FileDraft result = save(new FileDraft(draft.id, retained.toString(), draft.name, draft.durationMs, true));
                saved = true;
                return result;
            }
        } finally {
            if (partial.exists()) partial.delete();
            if (!saved && destination.exists()) destination.delete();
        }
    }

    void collectExpiredCopies(JobStore store) {
        synchronized (ADMISSION_LOCK) {
            Set<String> activeLocal;
            synchronized (LOCAL_ADMISSIONS) { activeLocal = new HashSet<>(LOCAL_ADMISSIONS); }
            Set<String> used = new HashSet<>();
            FileDraft draft = current();
            if (draft != null) rememberCopy(used, draft.uri);
            JSONArray jobs = store.list();
            for (int index = 0; index < jobs.length(); index++) {
                JSONObject job = jobs.optJSONObject(index);
                if (job != null) rememberCopy(used, job.optString("uri"));
            }
            File[] files = directory().listFiles();
            if (files == null) return;
            long oldest = System.currentTimeMillis() - ORPHAN_AGE_MS;
            for (File file : files) {
                String name = file.getName();
                if (file.isFile() && file.lastModified() < oldest && !used.contains(name)
                        && activeLocal.stream().noneMatch(id -> name.startsWith(id + "-"))) file.delete();
            }
        }
    }

    private void rememberCopy(Set<String> used, String value) {
        Uri uri = Uri.parse(value);
        if (authority.equals(uri.getAuthority())) used.add(uri.getLastPathSegment());
    }

    private File directory() { return new File(context.getFilesDir(), PATH); }

    private boolean privateCopyExists(Uri uri) {
        String name = uri.getLastPathSegment();
        return name != null && name.matches("[a-f0-9-]{73}\\.[a-zA-Z0-9]{1,8}") && new File(directory(), name).isFile();
    }

    private static boolean isMediaUri(Uri uri) {
        return uri != null && uri.isHierarchical() && ContentResolver.SCHEME_CONTENT.equals(uri.getScheme())
                && uri.getAuthority() != null && !uri.getAuthority().isEmpty() && uri.toString().length() <= MAX_URI_LENGTH;
    }

    private static String suffix(String name) {
        int dot = name.lastIndexOf('.');
        String extension = dot < 0 ? "" : name.substring(dot);
        return extension.matches("\\.[A-Za-z0-9]{1,8}") ? extension : ".mp4";
    }
}
