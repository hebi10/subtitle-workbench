package com.haebi.subtitle;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.io.IOException;
import java.util.Locale;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.*;

public class MicrophoneDraftStateTest {
    @Test public void successiveSentencesShareOnlyTheCapturedTurnTime() throws Exception {
        OnDeviceCueDraft draft = new OnDeviceCueDraft();
        assertEquals(3, draft.addCloudTranscript("첫 문장입니다. 다음 문장인가요? 마지막입니다!", Locale.KOREAN, 2_000, 8_000));
        JSONArray cues = draft.snapshot();
        assertEquals("첫 문장입니다.", cues.getJSONObject(0).getString("original"));
        assertEquals("다음 문장인가요?", cues.getJSONObject(1).getString("original"));
        assertEquals("마지막입니다!", cues.getJSONObject(2).getString("original"));
        assertEquals(2.0, cues.getJSONObject(0).getDouble("start"), 0.001);
        double previousEnd = 2.0;
        for (int i = 0; i < cues.length(); i++) {
            JSONObject cue = cues.getJSONObject(i);
            assertEquals(previousEnd, cue.getDouble("start"), 0.001);
            assertEquals("estimated", cue.getString("timingAccuracy"));
            assertTrue(cue.getDouble("end") > previousEnd);
            previousEnd = cue.getDouble("end");
        }
        assertEquals(8.0, previousEnd, 0.001);
    }

    @Test public void longRunsSplitWithoutBreakingUnicodeOrDiscardingText() throws Exception {
        OnDeviceCueDraft draft = new OnDeviceCueDraft();
        String text = "𠮷".repeat(150);
        assertEquals(3, draft.addCloudTranscript(text, Locale.JAPANESE, 0, 30_000));
        StringBuilder recovered = new StringBuilder();
        JSONArray cues = draft.snapshot();
        for (int i = 0; i < cues.length(); i++) {
            String line = cues.getJSONObject(i).getString("original");
            assertTrue(line.codePointCount(0, line.length()) <= 72);
            assertFalse(Character.isLowSurrogate(line.charAt(0)));
            assertFalse(Character.isHighSurrogate(line.charAt(line.length() - 1)));
            recovered.append(line);
        }
        assertEquals(text, recovered.toString());
    }

    @Test public void shortOneLineKeepsItsActualEndAfterEarlierTurn() throws Exception {
        OnDeviceCueDraft draft = new OnDeviceCueDraft();
        draft.addCloudTranscript("하나.", Locale.KOREAN, 0, 200);
        assertEquals(1, draft.addCloudTranscript("둘.", Locale.KOREAN, 1_000, 1_080));
        JSONObject cue = draft.snapshot().getJSONObject(1);
        assertEquals(1.0, cue.getDouble("start"), 0.001);
        assertEquals(1.08, cue.getDouble("end"), 0.001);
        assertEquals(0, draft.addCloudTranscript("   ", Locale.KOREAN, 2_000, 3_000));
    }

    @Test public void recreatedScreenObservesTheSameSaveWithoutWritingTwice() throws Exception {
        MicrophoneDraftState state = new MicrophoneDraftState();
        state.cues.add("완료된 문장", 0, 500);
        AtomicReference<Runnable> queued = new AtomicReference<>();
        AtomicInteger writes = new AtomicInteger();
        CompletableFuture<String> save = state.save(queued::set, snapshot -> {
            assertEquals("완료된 문장", snapshot.getJSONObject(0).getString("original"));
            writes.incrementAndGet();
            return "saved-caption";
        });
        assertSame(save, state.pendingSave());
        assertSame(save, state.save(Runnable::run, ignored -> {
            throw new AssertionError("A second write was scheduled");
        }));
        queued.get().run();
        assertEquals("saved-caption", save.get());
        assertEquals(1, writes.get());
    }

    @Test public void failedSaveLeavesItsDraftAvailableForExplicitRetry() throws Exception {
        MicrophoneDraftState state = new MicrophoneDraftState();
        state.cues.add("남은 자막", 0, 500);
        CompletableFuture<String> failed = state.save(Runnable::run, ignored -> {
            throw new IOException("fixture storage error");
        });
        assertTrue(failed.isCompletedExceptionally());
        state.clearFailedSave(failed);
        assertNull(state.pendingSave());
        assertEquals("남은 자막", state.cues.lastLine());
        assertEquals("saved", state.save(Runnable::run, ignored -> "saved").get());
    }
}
