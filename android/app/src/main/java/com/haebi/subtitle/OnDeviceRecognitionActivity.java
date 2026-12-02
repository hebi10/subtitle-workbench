package com.haebi.subtitle;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.speech.ModelDownloadListener;
import android.speech.RecognitionListener;
import android.speech.RecognitionSupport;
import android.speech.RecognitionSupportCallback;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Spinner;
import android.widget.TextView;

import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Only the OS on-device recognizer is used. This activity never sends microphone audio to OpenAI. */
public final class OnDeviceRecognitionActivity extends Activity {
    private static final int AUDIO_PERMISSION = 501;
    private static final long FINAL_RESULT_TIMEOUT_MS = 30_000L;
    private static final String[] LANGUAGES = {"ko-KR", "en-US", "ja-JP", "zh-CN"};

    private final ExecutorService storage = Executors.newSingleThreadExecutor();
    private MicrophoneDraftState draftState = new MicrophoneDraftState();
    private SpeechRecognizer modelRecognizer;
    private SpeechRecognizer recognizer;
    private Spinner language;
    private LinearLayout workflow;
    private Button startButton, stopButton, saveButton, downloadButton, checkButton;
    private TextView status, partial, completed;
    private NativeDesignSystem.RecognitionStatus captureStatus;
    private long utteranceStartMs;
    private boolean recognizing, saving, finishing, destroyed, finalizing, heardSpeech, awaitingMicrophonePermission;
    private int recognitionAttempt;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Runnable finalResultTimeout = () -> {
        if (!recognizing || !finalizing) return;
        cancelListening("최종 인식 결과를 받지 못했습니다. 다시 시도해 주세요.");
    };

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        setTitle("자막라인 · 온디바이스 마이크");
        if (getLastNonConfigurationInstance() instanceof MicrophoneDraftState) {
            draftState = (MicrophoneDraftState) getLastNonConfigurationInstance();
        }
        buildView();
        renderDraft();
        if (Build.VERSION.SDK_INT < 31 || !SpeechRecognizer.isOnDeviceRecognitionAvailable(this)) {
            showStatus("이 기기에서는 온디바이스 음성 인식이 제공되지 않습니다. Android 12 이상과 설치된 인식 엔진이 필요합니다.");
            startButton.setEnabled(false);
            checkButton.setEnabled(false);
            downloadButton.setEnabled(false);
        } else {
            try {
                modelRecognizer = SpeechRecognizer.createOnDeviceSpeechRecognizer(this);
                showStatus("기기 온디바이스 인식 서비스가 있습니다. 선택한 언어 모델은 아직 확인되지 않았으니 '언어 지원 확인'을 먼저 선택하세요.");
            } catch (RuntimeException error) {
                showStatus("온디바이스 음성 인식 서비스를 시작할 수 없습니다.");
                startButton.setEnabled(false);
                checkButton.setEnabled(false);
                downloadButton.setEnabled(false);
            }
        }
        if (draftState.pendingSave() != null) observeSave(draftState.pendingSave());
    }

    @Override public Object onRetainNonConfigurationInstance() {
        draftState.languageIndex = language.getSelectedItemPosition();
        return draftState;
    }

    private void buildView() {
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(NativeDesignSystem.canvas(this));
        scroll.setClipToPadding(false);
        scroll.setOnApplyWindowInsetsListener((view, insets) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets bars = insets.getInsets(android.view.WindowInsets.Type.systemBars() | android.view.WindowInsets.Type.displayCutout());
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            } else {
                view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                        insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            }
            return insets;
        });
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(16), dp(12), dp(16), dp(24));
        scroll.addView(root);
        setContentView(scroll);
        float density = getResources().getDisplayMetrics().density;
        NativeDesignSystem.header(root, "ON-DEVICE / MICROPHONE", "온디바이스 마이크 자막",
                "OpenAI API 키나 API 이용 요금은 필요하지 않습니다. 지원 언어와 인식 품질은 기기마다 다릅니다.", density);
        workflow = NativeDesignSystem.workflow(root, density, "언어", "인식", "저장");

        LinearLayout preparation = NativeDesignSystem.section(root, "01 / PREPARE", "인식 언어·모델", density);
        addText(preparation, "인식 언어", 14, true);
        language = new Spinner(this);
        language.setAdapter(new ArrayAdapter<>(this, android.R.layout.simple_spinner_dropdown_item,
                new String[]{"한국어", "English", "日本語", "中文"}));
        language.setSelection(draftState.languageIndex);
        language.setContentDescription("인식 언어");
        NativeDesignSystem.language(language, density);
        preparation.addView(language, new LinearLayout.LayoutParams(-1, -2));
        status = addText(preparation, "기기 음성 인식 지원 상태를 확인 중입니다.", 14, false);
        status.setTag("editorial-ondevice-readiness");
        NativeDesignSystem.statusPanel(status, density);
        checkButton = addButton(preparation, "언어 지원 확인", false, this::checkSupport);
        downloadButton = addButton(preparation, "온디바이스 언어 모델 다운로드 요청", false, this::downloadModel);
        NativeDesignSystem.pairActions(preparation, checkButton, downloadButton, density);
        NativeDesignSystem.helpDisclosure(preparation, "언어 모델 도움말",
                "모델은 Android 시스템 인식 서비스가 설치·관리하며 Whisper/Vosk 파일을 다운로드하는 기능이 아닙니다. Android 13 이상에서 다운로드를 요청할 수 있지만 요청 성공이 실제 언어 지원을 보장하지는 않습니다. '언어 지원 확인'으로 다시 확인하세요. 인식 시작 시 마이크 권한을 요청합니다.", density);

        LinearLayout capture = NativeDesignSystem.section(root, "02 / CAPTURE", "마이크 인식", density);
        startButton = addButton(capture, "마이크 인식 시작", true, this::requestStart);
        NativeDesignSystem.microphoneAction(startButton, density);
        stopButton = addButton(capture, "인식 종료", false, this::stopListening);
        stopButton.setEnabled(false);
        captureStatus = new NativeDesignSystem.RecognitionStatus(capture, "마이크를 시작하지 않았습니다.", density);
        addText(capture, "마이크 인식 결과", 15, true);
        partial = addText(capture, "마이크 입력 대기", 15, false);
        NativeDesignSystem.transcriptPanel(partial, density);

        LinearLayout result = NativeDesignSystem.section(root, "03 / RESULT", "확정된 자막", density);
        completed = addText(result, "확정된 문장이 없습니다.", 14, false);
        NativeDesignSystem.transcriptPanel(completed, density);
        saveButton = addButton(result, "완료 자막 저장 및 편집", true, this::save);
        saveButton.setEnabled(false);
        addText(result, "시간은 추정값입니다. 확정된 문장만 저장됩니다.", 13, false);
        NativeDesignSystem.helpDisclosure(result, "인식·저장 안내",
                "말을 마친 후 다음 문장은 인식을 다시 시작하세요. 자막 시간은 마이크 호출 시점을 기준으로 계산된 추정값이며, 확정되지 않은 임시 문장은 저장되지 않습니다.", density);
        addButton(root, "닫기", false, this::closeRequested);
    }

    private TextView addText(LinearLayout root, String text, int sp, boolean strong) {
        TextView node = new TextView(this);
        node.setText(text);
        NativeDesignSystem.text(node, sp, strong, getResources().getDisplayMetrics().density);
        root.addView(node, new LinearLayout.LayoutParams(-1, -2));
        return node;
    }

    private Button addButton(LinearLayout root, String label, boolean primary, Runnable action) {
        Button node = new Button(this);
        node.setText(label);
        NativeDesignSystem.button(node, primary, getResources().getDisplayMetrics().density);
        node.setOnClickListener(view -> action.run());
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2);
        params.topMargin = dp(7);
        root.addView(node, params);
        return node;
    }

    private int dp(int value) { return Math.round(getResources().getDisplayMetrics().density * value); }
    private void showStatus(String value) { if (!destroyed && status != null) status.setText(value); }
    private String chosenLanguage() { return LANGUAGES[language.getSelectedItemPosition()]; }

    private Intent recognitionIntent() {
        return new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE, chosenLanguage())
                .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
                .putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true);
    }

    private void checkSupport() {
        if (modelRecognizer == null || recognizing || saving) return;
        if (Build.VERSION.SDK_INT < 33) {
            showStatus("이 Android 버전에서는 모델 지원 조회가 제공되지 않습니다. 인식 버튼으로 확인하세요.");
            return;
        }
        showStatus("인식 언어 지원 상태 확인 중…");
        try {
            modelRecognizer.checkRecognitionSupport(recognitionIntent(), getMainExecutor(), new RecognitionSupportCallback() {
                @Override public void onSupportResult(RecognitionSupport supported) {
                    String desired = chosenLanguage();
                    boolean installed = containsLocale(supported.getInstalledOnDeviceLanguages(), desired);
                    boolean downloadable = containsLocale(supported.getSupportedOnDeviceLanguages(), desired);
                    boolean pending = containsLocale(supported.getPendingOnDeviceLanguages(), desired);
                    showStatus(installed ? "선택한 언어의 모델이 설치되어 있습니다." :
                            pending ? "모델 다운로드가 예약되어 있습니다." :
                            downloadable ? "모델 다운로드가 필요합니다. 다운로드 요청을 선택하세요." :
                            "해당 언어의 지원 목록이 없습니다. 다른 언어 또는 기기 인식 엔진을 확인하세요.");
                }
                @Override public void onError(int error) { showStatus("모델 지원 조회 실패 (" + error + ")."); }
            });
        } catch (RuntimeException error) { showStatus("이 기기에서는 지원 목록을 조회할 수 없습니다."); }
    }

    private static boolean containsLocale(List<String> list, String desired) {
        String root = desired.substring(0, 2).toLowerCase(Locale.ROOT);
        for (String item : list) {
            if (item.equalsIgnoreCase(desired) || item.equalsIgnoreCase(root)) return true;
        }
        return false;
    }

    private void downloadModel() {
        if (modelRecognizer == null || recognizing || saving) return;
        if (Build.VERSION.SDK_INT < 33) { showStatus("모델 다운로드 요청은 Android 13 이상에서 제공됩니다."); return; }
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                modelRecognizer.triggerModelDownload(recognitionIntent(), getMainExecutor(), new ModelDownloadListener() {
                    @Override public void onSuccess() { showStatus("모델 다운로드 완료. 인식을 시작할 수 있습니다."); }
                    @Override public void onScheduled() { showStatus("다운로드가 예약되었습니다. 기기의 알림과 설정을 확인하세요."); }
                    @Override public void onProgress(int percent) { showStatus("모델 다운로드 " + percent + "%"); }
                    @Override public void onError(int error) { showStatus("모델 다운로드 실패 (" + error + ")."); }
                });
            } else {
                modelRecognizer.triggerModelDownload(recognitionIntent());
                showStatus("기기 인식 서비스에 모델 다운로드를 요청했습니다. 언어 지원 확인으로 상태를 확인하세요.");
            }
        } catch (RuntimeException error) { showStatus("기기의 음성 인식 서비스가 다운로드를 지원하지 않습니다."); }
    }

    private void requestStart() {
        if (modelRecognizer == null || recognizing || saving || awaitingMicrophonePermission) return;
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            awaitingMicrophonePermission = true;
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, AUDIO_PERMISSION);
        } else startListening();
    }

    @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] grants) {
        super.onRequestPermissionsResult(code, permissions, grants);
        if (code == AUDIO_PERMISSION && awaitingMicrophonePermission) {
            awaitingMicrophonePermission = false;
            if (grants.length > 0 && grants[0] == PackageManager.PERMISSION_GRANTED) startListening();
            else captureStatus.show("마이크 권한이 거부되어 인식을 시작할 수 없습니다.", false);
        }
    }

    private void startListening() {
        if (Build.VERSION.SDK_INT < 31 || modelRecognizer == null || recognizing || saving || destroyed) return;
        recognizing = true;
        finalizing = false;
        heardSpeech = false;
        int attempt = ++recognitionAttempt;
        NativeDesignSystem.setWorkflowStep(workflow, 1, getResources().getDisplayMetrics().density);
        startButton.setEnabled(false);
        stopButton.setEnabled(true);
        saveButton.setEnabled(false);
        checkButton.setEnabled(false);
        downloadButton.setEnabled(false);
        language.setEnabled(false);
        utteranceStartMs = draftState.elapsedFromFirstCapture(SystemClock.elapsedRealtime());
        partial.setText("마이크 입력 대기");
        captureStatus.show("마이크 준비 중…", true);
        try {
            // Each attempt gets its own platform listener and Binder callback.
            recognizer = SpeechRecognizer.createOnDeviceSpeechRecognizer(this);
            recognizer.setRecognitionListener(recognitionListener(attempt));
            recognizer.startListening(recognitionIntent());
        } catch (RuntimeException error) {
            endListening(true);
            captureStatus.show("인식을 시작하지 못했습니다.", false);
        }
    }

    private void stopListening() {
        if (!recognizing || finalizing || recognizer == null) return;
        finalizeListening();
        try {
            recognizer.stopListening();
        } catch (RuntimeException error) {
            cancelListening("인식을 종료하지 못했습니다. 다시 시도해 주세요.");
        }
    }

    private void finalizeListening() {
        finalizing = true;
        stopButton.setEnabled(false);
        captureStatus.show("최종 결과를 확인하는 중…", true);
        mainHandler.postDelayed(finalResultTimeout, FINAL_RESULT_TIMEOUT_MS);
    }

    private void endListening(boolean cancelCapture) {
        mainHandler.removeCallbacks(finalResultTimeout);
        recognizing = false;
        releaseRecognizer(cancelCapture);
        captureStatus.hideProgress();
        NativeDesignSystem.setWorkflowStep(workflow, draftState.cues.size() > 0 ? 2 : 0,
                getResources().getDisplayMetrics().density);
        startButton.setEnabled(modelRecognizer != null && !saving);
        stopButton.setEnabled(false);
        saveButton.setEnabled(draftState.cues.size() > 0 && !saving);
        checkButton.setEnabled(modelRecognizer != null && !saving);
        downloadButton.setEnabled(modelRecognizer != null && !saving);
        language.setEnabled(!saving);
    }

    private void releaseRecognizer(boolean cancelCapture) {
        SpeechRecognizer finished = recognizer;
        recognizer = null;
        if (finished == null) return;
        if (cancelCapture) {
            try { finished.cancel(); } catch (RuntimeException ignored) {}
        }
        try { finished.destroy(); } catch (RuntimeException ignored) {}
    }

    private RecognitionListener recognitionListener(int attempt) {
        return new RecognitionListener() {
            private boolean current() {
                return !destroyed && recognizing && recognizer != null && attempt == recognitionAttempt;
            }

            @Override public void onReadyForSpeech(Bundle bundle) {
                if (current() && !finalizing && !heardSpeech) captureStatus.show("음성 입력 대기 중…", true);
            }
            @Override public void onBeginningOfSpeech() {
                if (current() && !finalizing && !heardSpeech) {
                    heardSpeech = true;
                    captureStatus.show("음성 인식 중…", true);
                }
            }
            @Override public void onRmsChanged(float value) {}
            @Override public void onBufferReceived(byte[] bytes) {}
            @Override public void onEndOfSpeech() {
                if (current() && !finalizing) finalizeListening();
            }
            @Override public void onPartialResults(Bundle results) {
                if (!current()) return;
                String text = firstResult(results);
                if (!text.isEmpty()) {
                    onBeginningOfSpeech();
                    partial.setText(text + "\n(임시 문장)");
                }
            }
            @Override public void onResults(Bundle results) {
                if (!current()) return;
                String text = firstResult(results);
                if (!text.isEmpty()) {
                    try {
                        draftState.cues.add(text, utteranceStartMs, draftState.elapsedFromFirstCapture(SystemClock.elapsedRealtime()));
                        renderDraft();
                        partial.setText("다음 문장은 인식을 다시 시작하세요.");
                        captureStatus.show("문장 인식 완료 · 계속 인식하거나 저장할 수 있습니다.", false);
                    } catch (Exception error) {
                        captureStatus.show("인식된 자막을 추가하지 못했습니다.", false);
                    }
                } else {
                    captureStatus.show("인식된 문장이 없습니다. 다시 시도하세요.", false);
                }
                endListening(false);
            }
            @Override public void onError(int error) {
                if (!current()) return;
                endListening(false);
                if (error == SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE || error == SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED) {
                    captureStatus.show("언어 모델이 없습니다. 다운로드를 요청하거나 다른 언어를 선택하세요. (" + error + ")", false);
                } else if (error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT) {
                    captureStatus.show("인식된 말이 없습니다. 다시 시도해 주세요.", false);
                } else {
                    captureStatus.show("음성 인식 오류 (" + error + "). 기기 서비스를 확인하세요.", false);
                }
            }
            @Override public void onEvent(int type, Bundle bundle) {}
        };
    }

    private static String firstResult(Bundle bundle) {
        ArrayList<String> list = bundle == null ? null : bundle.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
        return list == null || list.isEmpty() ? "" : String.valueOf(list.get(0)).trim();
    }

    private void save() {
        if (recognizing || saving || draftState.cues.size() == 0) return;
        String title = "온디바이스 마이크 " + new SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.KOREA).format(new Date());
        Context context = getApplicationContext();
        try {
            observeSave(draftState.save(storage, cues -> {
                try (JobStore store = new JobStore(context)) { return store.importCues(title, cues); }
            }));
        } catch (Exception error) {
            captureStatus.show("자막 확인에 실패했습니다. 다시 시도해 주세요.", false);
        }
    }

    private void renderDraft() {
        if (draftState.cues.size() == 0) return;
        completed.setText("확정된 자막 " + draftState.cues.size() + "개\n마지막 문장: " + draftState.cues.lastLine());
        NativeDesignSystem.setWorkflowStep(workflow, 2, getResources().getDisplayMetrics().density);
        saveButton.setEnabled(!recognizing && !saving);
    }

    private void observeSave(CompletableFuture<String> pending) {
        saving = true;
        NativeDesignSystem.setWorkflowStep(workflow, 2, getResources().getDisplayMetrics().density);
        saveButton.setEnabled(false);
        startButton.setEnabled(false);
        checkButton.setEnabled(false);
        downloadButton.setEnabled(false);
        language.setEnabled(false);
        captureStatus.show("자막을 저장하는 중…", true);
        pending.whenComplete((jobId, error) -> runOnUiThread(() -> {
            if (destroyed) return;
            if (error != null) {
                draftState.clearFailedSave(pending);
                saving = false;
                endListening(false);
                captureStatus.show("저장에 실패했습니다. 저장 공간을 확인하고 다시 시도하세요.", false);
                return;
            }
            setResult(RESULT_OK, new Intent().putExtra("jobId", jobId));
            finishing = true;
            finish();
        }));
    }

    private void closeRequested() {
        if (saving) return;
        cancelListening("마이크 인식을 중단했습니다. 확정된 자막은 유지됩니다.");
        if (draftState.cues.size() > 0 && !finishing) {
            new AlertDialog.Builder(this).setTitle("저장하지 않은 자막")
                    .setMessage("인식된 자막을 저장하지 않고 닫을까요?")
                    .setNegativeButton("취소", null)
                    .setPositiveButton("저장 없이 닫기", (dialog, which) -> finish()).show();
        } else finish();
    }

    @Override public void onBackPressed() { closeRequested(); }

    private void cancelListening(String message) {
        if (!recognizing) return;
        endListening(true);
        captureStatus.show(message, false);
    }

    @Override protected void onStop() {
        awaitingMicrophonePermission = false;
        cancelListening("마이크 인식을 중단했습니다. 확정된 자막은 유지됩니다.");
        captureStatus.hideProgress();
        super.onStop();
    }

    @Override protected void onDestroy() {
        destroyed = true;
        mainHandler.removeCallbacks(finalResultTimeout);
        releaseRecognizer(true);
        SpeechRecognizer models = modelRecognizer;
        modelRecognizer = null;
        if (models != null) {
            try { models.destroy(); } catch (RuntimeException ignored) {}
        }
        storage.shutdown();
        super.onDestroy();
    }
}
