package com.haebi.subtitle;

import android.content.Context;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.AudioRecordingConfiguration;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;

import org.json.JSONException;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import okhttp3.OkHttpClient;
import okhttp3.Dns;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;

/** Live microphone PCM is streamed only after a user explicitly chooses paid GPT transcription. */
final class LiveTranscriptionClient {
    enum Phase { CONNECTING, LISTENING, FINALIZING }

    interface Listener {
        void onStatus(Phase phase, String text);
        void onDelta(String text);
        void onFinal(String text, long captureStartMs, long audioDurationMs);
        void onError(String text);
    }

    private static final long MAX_RECORDING_MS = 5L * 60_000;
    private static final int BYTES_PER_SECOND = RealtimeTranscriptionProtocol.SAMPLE_RATE * 2;
    private static final int MAX_CAPTURE_BYTES = (int) (MAX_RECORDING_MS * BYTES_PER_SECOND / 1_000);
    private static final String MUTED = "기기에서 마이크 입력이 차단되어 전송을 중단했습니다. 마이크 액세스와 다른 녹음 앱을 확인해 주세요.";
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final AudioManager audioManager;
    private final Listener listener;
    private final CountDownLatch sessionReady = new CountDownLatch(1);
    private volatile CloudAccess access;
    private final OkHttpClient http = new OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS).readTimeout(0, TimeUnit.MILLISECONDS)
            .followRedirects(false).followSslRedirects(false)
            .dns(host -> {
                java.util.List<java.net.InetAddress> addresses = Dns.SYSTEM.lookup(host);
                CloudAccess selected = access;
                if (selected != null && selected.isRelay()) {
                    try { for (java.net.InetAddress address : addresses) CloudAccess.requirePublicAddress(address); }
                    catch (java.io.IOException error) { throw new java.net.UnknownHostException("테스트 서버는 공개 인터넷 주소를 사용해야 합니다."); }
                }
                return addresses;
            })
            .pingInterval(30, TimeUnit.SECONDS).build();
    private volatile WebSocket socket;
    private volatile AudioRecord recorder;
    private volatile boolean capturing, cancelled, stopping, completed;
    private volatile long captureStartMs;
    private volatile int bytesSent;
    private final String language;

    LiveTranscriptionClient(Context context, String language, Listener listener) {
        this.audioManager = context.getSystemService(AudioManager.class);
        this.language = language;
        this.listener = listener;
    }

    void start(String apiKey) {
        start(CloudAccess.personal(apiKey));
    }

    void start(CloudAccess selected) {
        if (selected == null) throw new IllegalArgumentException("클라우드 연결을 먼저 설정해 주세요.");
        if (audioManager == null) {
            fail("기기의 마이크 상태를 확인할 수 없습니다.");
            return;
        }
        if (audioManager.isMicrophoneMute()) {
            fail(MUTED);
            return;
        }
        access = selected;
        postStatus(Phase.CONNECTING, "마이크 상태를 확인하는 중…");
        new Thread(() -> capture(selected), "haebi-live-microphone").start();
    }

    private synchronized void openSocket(CloudAccess selected, AudioRecord active) {
        if (cancelled || stopping) return;
        if (microphoneMuted(active)) { fail(MUTED); return; }
        postStatus(Phase.CONNECTING, selected.isRelay() ? "테스트 서버에 연결 중…" : "OpenAI에 연결 중…");
        Request request = new Request.Builder().url(selected.realtimeUrl())
                .header("Authorization", "Bearer " + selected.token())
                .build();
        socket = http.newWebSocket(request, new WebSocketListener() {
            @Override public void onOpen(WebSocket ws, Response response) {
                synchronized (LiveTranscriptionClient.this) {
                    if (cancelled || stopping) { ws.cancel(); return; }
                    if (microphoneMuted(active)) { fail(MUTED); return; }
                    try {
                        if (!ws.send(RealtimeTranscriptionProtocol.sessionUpdate(language))) fail("실시간 전사 설정을 보낼 수 없습니다.");
                    } catch (JSONException | IllegalArgumentException error) { fail("실시간 인식 모델 설정이 올바르지 않습니다."); }
                }
            }

            @Override public void onMessage(WebSocket ws, String message) {
                if (cancelled || completed) return;
                try {
                    String type = RealtimeTranscriptionProtocol.eventType(message);
                    if ("session.updated".equals(type)) {
                        sessionReady.countDown();
                    } else if ("conversation.item.input_audio_transcription.delta".equals(type)) {
                        String delta = RealtimeTranscriptionProtocol.eventText(message, false);
                        if (!delta.isEmpty()) ui.post(() -> { if (!cancelled) listener.onDelta(delta); });
                    } else if ("conversation.item.input_audio_transcription.completed".equals(type)) {
                        if (!stopping || bytesSent == 0) return;
                        String text = RealtimeTranscriptionProtocol.eventText(message, true);
                        completed = true;
                        capturing = false;
                        ws.close(1000, "Done");
                        long durationMs = bytesSent * 1_000L / BYTES_PER_SECOND;
                        ui.post(() -> { if (!cancelled) listener.onFinal(text, captureStartMs, durationMs); });
                    } else if ("error".equals(type)) {
                        fail(selected.isRelay() ? "테스트 서버가 요청을 처리하지 못했습니다. 접근 코드와 테스트 한도를 확인하세요." : "OpenAI 실시간 전사 서버가 요청을 처리하지 못했습니다. 키와 사용 한도를 확인하세요.");
                    }
                } catch (JSONException error) { fail("실시간 전사 응답 형식이 올바르지 않습니다."); }
            }

            @Override public void onFailure(WebSocket ws, Throwable error, Response response) {
                if (!cancelled && !completed) fail("실시간 전사 연결이 끊어졌습니다. 네트워크와 API 권한을 확인하세요.");
            }

            @Override public void onClosed(WebSocket ws, int code, String reason) {
                if (!cancelled && !completed) fail("실시간 전사 연결이 종료되었습니다. 다시 시도하세요.");
            }
        });
    }

    private void capture(CloudAccess selected) {
        AudioRecord active = null;
        try {
            if (cancelled || stopping) return;
            int min = AudioRecord.getMinBufferSize(RealtimeTranscriptionProtocol.SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
            if (min <= 0) { fail("이 기기는 24kHz PCM16 마이크 녹음을 지원하지 않습니다."); return; }
            int bufferSize = Math.max(min * 2, 19_200);
            active = new AudioRecord(MediaRecorder.AudioSource.MIC, RealtimeTranscriptionProtocol.SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, bufferSize);
            if (active.getState() != AudioRecord.STATE_INITIALIZED) {
                fail("마이크를 초기화할 수 없습니다.");
                return;
            }
            synchronized (this) {
                if (cancelled || stopping) return;
                recorder = active;
                active.startRecording();
            }
            if (active.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) {
                if (!cancelled && !stopping) fail("마이크 녹음이 시작되지 않았습니다.");
                return;
            }
            if (!verifyActiveInput(active)) return;
            openSocket(selected, active);
            byte[] pcm = new byte[9_600];
            if (!waitForSession(active, pcm)) return;

            synchronized (this) {
                if (cancelled || stopping || completed) return;
                captureStartMs = SystemClock.elapsedRealtime();
                capturing = true;
            }
            postStatus(Phase.LISTENING, "음성 입력 대기 중…");
            while (capturing && !cancelled) {
                if (bytesSent >= MAX_CAPTURE_BYTES || SystemClock.elapsedRealtime() - captureStartMs >= MAX_RECORDING_MS) {
                    finalizeAtLimit();
                    break;
                }
                if (microphoneMuted(active)) { fail(MUTED); break; }
                int n = active.read(pcm, 0, Math.min(pcm.length, MAX_CAPTURE_BYTES - bytesSent));
                if (!capturing || cancelled) break;
                if (n < 0) { fail("마이크 데이터를 읽을 수 없습니다."); break; }
                if (n >= 2 && !sendAudio(active, pcm, n - (n % 2))) break;
            }
        } catch (SecurityException error) { fail("마이크 접근 권한이 없습니다."); }
        catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            fail("실시간 인식 준비가 중단되었습니다. 다시 시작해 주세요.");
        } catch (Exception error) {
            fail("마이크 실시간 처리에 실패했습니다.");
        } finally {
            finishCapture(active);
        }
    }

    private boolean verifyActiveInput(AudioRecord active) throws InterruptedException {
        if (Build.VERSION.SDK_INT >= 29) {
            long started = SystemClock.elapsedRealtime();
            while (active.getActiveRecordingConfiguration() == null) {
                if (cancelled || stopping) return false;
                if (audioManager.isMicrophoneMute()) { fail(MUTED); return false; }
                if (SystemClock.elapsedRealtime() - started >= 1_000L) {
                    fail("활성 마이크의 상태를 확인할 수 없습니다. 다른 녹음 앱을 닫고 다시 시도해 주세요.");
                    return false;
                }
                Thread.sleep(25L);
            }
        }
        if (!microphoneMuted(active)) return true;
        fail(MUTED);
        return false;
    }

    private boolean microphoneMuted(AudioRecord active) {
        if (audioManager.isMicrophoneMute()) return true;
        if (Build.VERSION.SDK_INT >= 29) {
            AudioRecordingConfiguration config = active.getActiveRecordingConfiguration();
            return config != null && config.isClientSilenced();
        }
        return false;
    }

    private boolean waitForSession(AudioRecord active, byte[] pcm) throws InterruptedException {
        long started = SystemClock.elapsedRealtime();
        while (!cancelled && !stopping && !completed) {
            boolean ready = sessionReady.await(50L, TimeUnit.MILLISECONDS);
            if (cancelled || stopping || completed) return false;
            if (microphoneMuted(active)) { fail(MUTED); return false; }
            // Discard audio captured during the microphone check and connection setup.
            int pendingBytes = active.getBufferSizeInFrames() * 2;
            while (pendingBytes > 0 && !cancelled && !stopping) {
                int discarded = active.read(pcm, 0, Math.min(pcm.length, pendingBytes), AudioRecord.READ_NON_BLOCKING);
                if (discarded < 0) {
                    if (!cancelled && !stopping) fail("마이크 데이터를 읽을 수 없습니다.");
                    return false;
                }
                if (discarded == 0) break;
                pendingBytes -= discarded;
            }
            if (ready) return true;
            if (SystemClock.elapsedRealtime() - started >= 30_000L) {
                fail("실시간 인식 서버의 연결 준비 시간이 초과되었습니다.");
                return false;
            }
        }
        return false;
    }

    private synchronized boolean sendAudio(AudioRecord active, byte[] pcm, int length) throws JSONException {
        if (!capturing || cancelled || stopping || completed) return false;
        if (microphoneMuted(active)) { fail(MUTED); return false; }
        if (!socket.send(RealtimeTranscriptionProtocol.append(pcm, length))) {
            fail("실시간 음성을 전송할 수 없습니다.");
            return false;
        }
        bytesSent += length;
        return true;
    }

    private synchronized void finalizeAtLimit() {
        if (cancelled || stopping || completed) return;
        stopping = true;
        capturing = false;
        postStatus(Phase.FINALIZING, "5분 인식 제한에 도달했습니다. 최종 결과를 확인하는 중…");
        scheduleFinalDeadline();
    }

    private synchronized void finishCapture(AudioRecord active) {
        if (active != null) {
            stopRecorder(active);
            active.release();
        }
        recorder = null;
        if (!stopping || cancelled || completed) return;
        if (bytesSent == 0 || socket == null) {
            fail("전송된 음성이 없습니다. 마이크를 확인하고 다시 시도하세요.");
        } else if (!socket.send(RealtimeTranscriptionProtocol.commit())) {
            fail("실시간 전사 완료 요청을 보낼 수 없습니다.");
        } else {
            postStatus(Phase.FINALIZING, "최종 결과를 확인하는 중…");
        }
    }

    synchronized void stop() {
        if (cancelled || completed || stopping) return;
        if (!capturing) {
            fail("실시간 연결 준비 중 중단했습니다. 다시 시작해 주세요.");
            return;
        }
        stopping = true;
        capturing = false;
        scheduleFinalDeadline();
        stopRecorder(recorder);
    }

    private void scheduleFinalDeadline() {
        ui.postDelayed(() -> {
            if (stopping && !completed && !cancelled)
                fail("최종 자막 응답 시간이 초과되었습니다. 이전에 확정된 결과는 유지됩니다.");
        }, 60_000L);
    }

    synchronized void abort() {
        cancelled = true;
        capturing = false;
        stopping = true;
        stopRecorder(recorder);
        sessionReady.countDown();
        WebSocket ws = socket;
        if (ws != null) ws.cancel();
        http.dispatcher().executorService().shutdown();
        http.connectionPool().evictAll();
    }

    private static void stopRecorder(AudioRecord audio) {
        if (audio == null) return;
        try { if (audio.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) audio.stop(); }
        catch (RuntimeException ignored) { }
    }

    private synchronized void fail(String message) {
        if (cancelled || completed) return;
        abort();
        ui.post(() -> listener.onError(message));
    }

    private void postStatus(Phase phase, String text) {
        ui.post(() -> { if (!cancelled && !completed) listener.onStatus(phase, text); });
    }
}
