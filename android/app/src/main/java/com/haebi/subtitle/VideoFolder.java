package com.haebi.subtitle;

import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.net.Uri;
import android.provider.DocumentsContract;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.PriorityQueue;

/** Searches only direct video children of the folder chosen in Android's folder picker. */
final class VideoFolder {
    private static final int MAX_RESULTS = 60;
    private static final String FOLDER = "tree";
    private static final String NOT_AVAILABLE = "선택한 폴더를 읽을 수 없습니다. 폴더를 다시 선택해 주세요.";
    private final ContentResolver resolver;
    private final SharedPreferences preferences;
    private final Map<String, Uri> displayed = new HashMap<>();

    VideoFolder(Context context) {
        resolver = context.getContentResolver();
        preferences = context.getSharedPreferences("video_folder", Context.MODE_PRIVATE);
    }

    static Intent picker() {
        return new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION | Intent.FLAG_GRANT_PREFIX_URI_PERMISSION);
    }

    JSONObject select(Uri tree) throws Exception {
        if (tree == null || !ContentResolver.SCHEME_CONTENT.equals(tree.getScheme()) || !DocumentsContract.isTreeUri(tree))
            throw new IllegalArgumentException(NOT_AVAILABLE);
        try { resolver.takePersistableUriPermission(tree, Intent.FLAG_GRANT_READ_URI_PERMISSION); }
        catch (RuntimeException error) { throw new IllegalArgumentException(NOT_AVAILABLE); }
        JSONObject results = search(tree, "");
        if (!preferences.edit().putString(FOLDER, tree.toString()).commit())
            throw new IllegalArgumentException("선택한 폴더 정보를 저장하지 못했습니다.");
        return results;
    }

    JSONObject list(String filter) throws Exception {
        String value = preferences.getString(FOLDER, "");
        if (value.isEmpty()) return new JSONObject().put("folderName", "").put("items", new JSONArray());
        return search(Uri.parse(value), filter);
    }

    Uri requireVisible(String document) {
        Uri uri = displayed.get(document);
        if (uri == null) throw new IllegalArgumentException("폴더에서 찾은 영상 목록을 다시 열어 주세요.");
        return uri;
    }

    private JSONObject search(Uri tree, String filter) throws Exception {
        displayed.clear();
        String treeId = DocumentsContract.getTreeDocumentId(tree);
        Uri root = DocumentsContract.buildDocumentUriUsingTree(tree, treeId);
        Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, treeId);
        String[] columns = {
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE,
                DocumentsContract.Document.COLUMN_LAST_MODIFIED
        };
        String needle = filter.trim().toLowerCase(Locale.ROOT);
        Comparator<Video> newest = Comparator.comparingLong((Video video) -> video.modifiedAt).reversed()
                .thenComparing(video -> video.name, String.CASE_INSENSITIVE_ORDER).thenComparing(video -> video.documentId);
        PriorityQueue<Video> best = new PriorityQueue<>(MAX_RESULTS, newest.reversed());
        boolean more = false;
        String name;
        try (Cursor rootCursor = resolver.query(root, new String[]{columns[1]}, null, null, null);
                Cursor files = resolver.query(children, columns, null, null, null)) {
            if (rootCursor == null || !rootCursor.moveToFirst() || files == null)
                throw new IllegalArgumentException(NOT_AVAILABLE);
            name = rootCursor.getString(0);
            while (files.moveToNext()) {
                String document = files.getString(0);
                String title = files.getString(1);
                String mime = files.getString(2);
                if (document != null && title != null && mime != null && mime.startsWith("video/")
                        && title.toLowerCase(Locale.ROOT).contains(needle)) {
                    best.add(new Video(document, title, files.getLong(3)));
                    if (best.size() > MAX_RESULTS) {
                        best.remove();
                        more = true;
                    }
                }
            }
        } catch (RuntimeException error) { throw new IllegalArgumentException(NOT_AVAILABLE); }
        List<Video> matches = new ArrayList<>(best);
        matches.sort(newest);
        JSONArray items = new JSONArray();
        for (Video video : matches) {
            displayed.put(video.documentId, DocumentsContract.buildDocumentUriUsingTree(tree, video.documentId));
            items.put(new JSONObject().put("id", video.documentId).put("name", video.name).put("modifiedAt", video.modifiedAt));
        }
        return new JSONObject().put("folderName", name == null ? "선택한 폴더" : name).put("items", items).put("hasMore", more);
    }

    private static final class Video {
        final String documentId, name;
        final long modifiedAt;

        Video(String documentId, String name, long modifiedAt) {
            this.documentId = documentId;
            this.name = name;
            this.modifiedAt = modifiedAt;
        }
    }
}
