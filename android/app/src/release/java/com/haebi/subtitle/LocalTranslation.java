package com.haebi.subtitle;

import com.google.android.gms.tasks.Task;
import com.google.android.gms.tasks.Tasks;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.IOException;

/** A restored trial job keeps its saved cues without running the unvalidated engine in release builds. */
final class LocalTranslation implements AutoCloseable {
    private static final String UNAVAILABLE = "기기 번역은 테스트 앱에서만 사용할 수 있습니다. 저장된 원문 자막은 유지됩니다.";

    private LocalTranslation() {}

    static Task<Void> download(JSONObject settings) {
        return Tasks.forException(new IOException(UNAVAILABLE));
    }

    static Task<Boolean> isReady(JSONObject settings) { return Tasks.forResult(false); }

    static LocalTranslation open(JSONObject settings, OpenAiClient.Cancellation token) throws IOException {
        throw new IOException(UNAVAILABLE);
    }

    JSONArray translate(JSONArray batch, OpenAiClient.Cancellation token) throws IOException {
        throw new IOException(UNAVAILABLE);
    }

    @Override public void close() {}
}
