package com.haebi.subtitle;

import org.json.JSONException;
import org.json.JSONObject;

/** Persisted selection. Provider URIs stay in native draft storage. */
final class FileDraft {
    final String id;
    final String uri;
    final String name;
    final long durationMs;
    final boolean durable;

    FileDraft(String id, String uri, String name, long durationMs, boolean durable) {
        this.id = id;
        this.uri = uri;
        this.name = name;
        this.durationMs = durationMs;
        this.durable = durable;
    }

    static FileDraft fromStorage(JSONObject saved) throws JSONException {
        return new FileDraft(saved.getString("id"), saved.getString("uri"), saved.getString("name"),
                saved.getLong("durationMs"), saved.getBoolean("durable"));
    }

    JSONObject storage() throws JSONException {
        return new JSONObject().put("id", id).put("uri", uri).put("name", name).put("durationMs", durationMs)
                .put("durable", durable);
    }

    JSONObject bridge(boolean readable) throws JSONException {
        return new JSONObject().put("id", id).put("name", name).put("durationMs", durationMs)
                .put("needsReselect", !readable).put("requiresCopy", readable && !durable);
    }
}
