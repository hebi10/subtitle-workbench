package com.haebi.subtitle;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowInsets;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Spinner;
import android.widget.TextView;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** A foreground-only, user-initiated paid transcription session. */
public final class CloudLiveRecognitionActivity extends Activity {
    private static final int MICROPHONE_PERMISSION = 509;
    private static final String[] LANGUAGES = {"auto", "ko", "en", "ja", "zh"};
    private final ExecutorService storage = Executors.newSingleThreadExecutor();
    private MicrophoneDraftState draftState = new MicrophoneDraftState();
    private LiveTranscriptionClient client;
    private Spinner language;
    private LinearLayout workflow;
    private Button start, stop, save;
    private TextView partial, completed, disclosure;
    private NativeDesignSystem.RecognitionStatus status;
    private final StringBuilder liveText = new StringBuilder();
    private boolean saving, destroyed, finishing, finalizing, receivedText, awaitingMicrophonePermission, connectionReady;
    private int recognitionAttempt;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        setTitle("자막라인 · GPT 실시간 인식");
        if (getLastNonConfigurationInstance() instanceof MicrophoneDraftState) {
            draftState = (MicrophoneDraftState) getLastNonConfigurationInstance();
        }
        buildView();
        try {
            updateDisclosure(new CloudAccessStore(this).current());
            connectionReady = true;
        } catch (RuntimeException error) {
            disclosure.setText("연결 필요 · 개인 API 또는 테스트 서버를 설정에 저장해 주세요. 개인 API 이용 요금은 별도입니다.");
            status.show("연결을 저장한 후 인식을 시작할 수 있습니다.", false);
        }
        renderDraft();
        resetActions();
        if (draftState.pendingSave() != null) observeSave(draftState.pendingSave());
    }

    @Override public Object onRetainNonConfigurationInstance() {
        draftState.languageIndex = language.getSelectedItemPosition();
        return draftState;
    }

    private int dp(int amount) { return Math.round(getResources().getDisplayMetrics().density * amount); }

    private TextView label(LinearLayout root, String text, int size, boolean strong) {
        TextView view = new TextView(this);
        view.setText(text);
        NativeDesignSystem.text(view, size, strong, getResources().getDisplayMetrics().density);
        root.addView(view, new LinearLayout.LayoutParams(-1, -2));
        return view;
    }

    private Button button(LinearLayout root, String text, boolean primary, Runnable action) {
        Button view = new Button(this);
        view.setText(text);
        NativeDesignSystem.button(view, primary, getResources().getDisplayMetrics().density);
        view.setOnClickListener(v -> action.run());
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
        lp.topMargin = dp(8);
        root.addView(view, lp);
        return view;
    }

    private void buildView() {
        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(NativeDesignSystem.canvas(this));
        scroll.setFillViewport(true);
        scroll.setClipToPadding(false);
        scroll.setOnApplyWindowInsetsListener((view, insets) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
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
        NativeDesignSystem.header(root, "CLOUD / REALTIME", "GPT 실시간 마이크 자막",
                "실제 모델 gpt-live-transcribe · 최대 5분. 아래 연결 및 비용 안내를 확인하세요.", density);
        workflow = NativeDesignSystem.workflow(root, density, "연결", "인식", "저장");

        LinearLayout connection = NativeDesignSystem.section(root, "01 / CONNECTION", "연결·인식 언어", density);
        disclosure = label(connection,
                "연결 확인 중 · 개인 API 이용 요금 별도 청구, 테스트 서버 공유 한도 적용. 시작 전 전송 대상을 확인하세요.",
                14, false);
        disclosure.setTag("editorial-cloud-disclosure");
        NativeDesignSystem.statusPanel(disclosure, density);
        label(connection, "인식 언어", 14, true);
        language = new Spinner(this);
        language.setAdapter(new ArrayAdapter<>(this, android.R.layout.simple_spinner_dropdown_item,
                new String[]{"자동 감지", "한국어", "English", "日本語", "中文"}));
        language.setSelection(draftState.languageIndex);
        language.setContentDescription("인식 언어");
        NativeDesignSystem.language(language, density);
        connection.addView(language, new LinearLayout.LayoutParams(-1, -2));
        NativeDesignSystem.helpDisclosure(connection, "연결·전송·요금 상세",
                "개인 API 연결은 본인의 OpenAI 계정에 음성 인식 요금이 청구됩니다. 테스트 연결은 등록된 서버를 거쳐 OpenAI로 전송하며 서버의 공유 사용량 한도가 적용됩니다. 마이크 권한은 사용자가 시작할 때 요청하고, 화면을 떠나면 전송을 중단합니다.", density);

        LinearLayout capture = NativeDesignSystem.section(root, "02 / LIVE", "실시간 음성 인식", density);
        start = button(capture, "유료 GPT 실시간 인식 시작", true, this::requestStart);
        NativeDesignSystem.microphoneAction(start, density);
        stop = button(capture, "인식 종료 및 결과 확정", false, this::stopRecognition);
        stop.setEnabled(false);
        status = new NativeDesignSystem.RecognitionStatus(capture, "마이크를 시작하지 않았습니다.", density);
        label(capture, "실시간 인식 결과", 15, true);
        partial = label(capture, "대기 중", 15, false);
        NativeDesignSystem.transcriptPanel(partial, density);

        LinearLayout result = NativeDesignSystem.section(root, "03 / RESULT", "확정된 자막", density);
        completed = label(result, "저장할 자막이 없습니다.", 14, false);
        NativeDesignSystem.transcriptPanel(completed, density);
        save = button(result, "자막 작업 기록 저장 및 편집", true, this::saveCues);
        save.setEnabled(false);
        label(result, "최대 5분 인식할 수 있으며 자막 구간 시간은 추정값입니다.", 13, false);
        NativeDesignSystem.helpDisclosure(result, "시간·전송 안내",
                "한 번에 최대 5분 동안 인식할 수 있습니다. 말하는 도중 텍스트가 표시되고 종료하면 확정된 텍스트를 여러 자막으로 나눕니다. 구간 시간은 녹음 길이와 문장 길이로 추정하므로 필요하면 편집에서 맞춰 주세요. 화면을 벗어나면 마이크 전송을 중지합니다.", density);
        button(root, "닫기", false, this::closeRequested);
    }

    private String chosenLanguage() { return LANGUAGES[language.getSelectedItemPosition()]; }

    private void updateDisclosure(CloudAccess access) {
        disclosure.setText(access.isRelay()
                ? "테스트 서버: " + access.origin() + "\n마이크 음성을 서버를 거쳐 OpenAI로 전송합니다. 개인 API 요금은 없으나 서버 공유 한도가 적용됩니다. 인식 시작 후에만 전송합니다."
                : "개인 API 연결: OpenAI\n마이크 음성을 OpenAI로 전송합니다. API 이용 요금이 본인 계정에 별도 청구됩니다. 인식 시작 후에만 전송합니다.");
        start.setText(access.isRelay() ? "테스트 GPT 실시간 인식 시작" : "유료 GPT 실시간 인식 시작");
    }

    private void requestStart() {
        if (saving || client != null || awaitingMicrophonePermission) return;
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            awaitingMicrophonePermission = true;
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, MICROPHONE_PERMISSION);
            return;
        }
        startRecognition();
    }

    @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grants) {
        super.onRequestPermissionsResult(requestCode, permissions, grants);
        if (requestCode == MICROPHONE_PERMISSION && awaitingMicrophonePermission) {
            awaitingMicrophonePermission = false;
            if (grants.length > 0 && grants[0] == PackageManager.PERMISSION_GRANTED) startRecognition();
            else status.show("마이크 권한이 없어 실시간 인식을 시작할 수 없습니다.", false);
        }
    }

    private void startRecognition() {
        if (client != null || saving || destroyed) return;
        final CloudAccess access;
        try { access = new CloudAccessStore(this).current(); updateDisclosure(access); }
        catch (RuntimeException error) { status.show("클라우드 연결을 읽을 수 없습니다. 설정에서 개인 API 또는 테스트 연결을 확인해 주세요.", false); return; }
        String inputLanguage = chosenLanguage();
        Locale captionLanguage = "auto".equals(inputLanguage) ? Locale.ROOT : Locale.forLanguageTag(inputLanguage);
        liveText.setLength(0);
        finalizing = false;
        receivedText = false;
        int attempt = ++recognitionAttempt;
        status.show("연결 준비 중…", true);
        partial.setText("음성 입력 대기");
        start.setEnabled(false);
        stop.setEnabled(true);
        save.setEnabled(false);
        language.setEnabled(false);
        NativeDesignSystem.setWorkflowStep(workflow, 1, getResources().getDisplayMetrics().density);
        client = new LiveTranscriptionClient(getApplicationContext(), inputLanguage, new LiveTranscriptionClient.Listener() {
            @Override public void onStatus(LiveTranscriptionClient.Phase phase, String value) {
                if (!isCurrentRecognition(attempt)) return;
                if (phase == LiveTranscriptionClient.Phase.FINALIZING) {
                    finalizing = true;
                    stop.setEnabled(false);
                } else if (finalizing || receivedText) {
                    return;
                }
                status.show(value, true);
            }
            @Override public void onDelta(String value) {
                if (!isCurrentRecognition(attempt)) return;
                if (!receivedText && !finalizing) status.show("음성 인식 중…", true);
                receivedText = true;
                if (liveText.length() < 10000) liveText.append(value, 0, Math.min(value.length(), 10000 - liveText.length()));
                partial.setText(liveText.toString());
            }
            @Override public void onFinal(String text, long captureStartMs, long audioDurationMs) {
                if (!isCurrentRecognition(attempt)) return;
                releaseClient();
                try {
                    long startMs = draftState.elapsedFromFirstCapture(captureStartMs);
                    int count = draftState.cues.addCloudTranscript(text, captionLanguage, startMs, startMs + audioDurationMs);
                    renderDraft();
                    partial.setText(count > 0 ? "최종 자막 " + count + "개 수신 완료" : "확정 자막 없음");
                    status.show(count > 0 ? "자막 인식 완료 · 계속 인식하거나 저장할 수 있습니다."
                            : "인식 결과가 없습니다. 다시 시작해 주세요.", false);
                } catch (Exception error) {
                    partial.setText("확정된 자막을 추가하지 못했습니다.");
                    status.show("인식된 텍스트를 자막 구간으로 나누지 못했습니다. 이전에 확정한 자막은 유지됩니다.", false);
                }
                resetActions();
            }
            @Override public void onError(String error) {
                if (!isCurrentRecognition(attempt)) return;
                releaseClient();
                partial.setText("전사 실패 · 임시 인식 문장은 저장되지 않았습니다.");
                status.show(error, false);
                resetActions();
            }
        });
        try { client.start(access); }
        catch (RuntimeException error) {
            releaseClient();
            status.show("실시간 전사 연결을 시작하지 못했습니다.", false);
            resetActions();
        }
    }

    private void stopRecognition() {
        if (client == null || finalizing) return;
        finalizing = true;
        stop.setEnabled(false);
        status.show("최종 결과를 확인하는 중…", true);
        client.stop();
    }

    private boolean isCurrentRecognition(int attempt) {
        return !destroyed && client != null && recognitionAttempt == attempt;
    }

    private void releaseClient() {
        if (client != null) {
            client.abort();
            client = null;
        }
        status.hideProgress();
    }

    private void resetActions() {
        NativeDesignSystem.setWorkflowStep(workflow, draftState.cues.size() > 0 ? 2 : 0,
                getResources().getDisplayMetrics().density);
        start.setEnabled(connectionReady && !saving);
        stop.setEnabled(false);
        save.setEnabled(!saving && draftState.cues.size() > 0);
        language.setEnabled(!saving);
    }

    private void renderDraft() {
        if (draftState.cues.size() > 0) {
            completed.setText("확정 자막 " + draftState.cues.size() + "개\n마지막: " + draftState.cues.lastLine());
        }
    }

    private void saveCues() {
        if (client != null || saving || draftState.cues.size() == 0) return;
        String title = "GPT 실시간 마이크 " + new SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.KOREA).format(new Date());
        Context context = getApplicationContext();
        try {
            observeSave(draftState.save(storage, cues -> {
                try (JobStore store = new JobStore(context)) { return store.importCues(title, cues); }
            }));
        } catch (Exception error) {
            status.show("자막 저장 자료에 오류가 있습니다. 다시 시도해 주세요.", false);
        }
    }

    private void observeSave(CompletableFuture<String> pending) {
        saving = true;
        resetActions();
        status.show("자막 작업 기록을 저장하는 중…", true);
        pending.whenComplete((jobId, error) -> runOnUiThread(() -> {
            if (destroyed) return;
            if (error != null) {
                draftState.clearFailedSave(pending);
                saving = false;
                resetActions();
                status.show("자막 저장에 실패했습니다. 저장 공간을 확인하고 다시 시도하세요.", false);
                return;
            }
            setResult(RESULT_OK, new Intent().putExtra("jobId", jobId));
            finishing = true;
            finish();
        }));
    }

    private void closeRequested() {
        if (saving) return;
        stopOnLeave();
        resetActions();
        if (draftState.cues.size() > 0 && !finishing) {
            new AlertDialog.Builder(this).setTitle("저장하지 않은 자막")
                    .setMessage("확정된 자막을 저장하지 않고 닫을까요?")
                    .setNegativeButton("취소", null)
                    .setPositiveButton("저장 없이 닫기", (dialog, value) -> finish()).show();
        } else finish();
    }

    @Override public void onBackPressed() { closeRequested(); }

    private void stopOnLeave() {
        if (client != null) {
            releaseClient();
            resetActions();
            status.show("마이크 전송을 중단했습니다. 확정된 자막은 유지됩니다.", false);
        }
    }

    @Override protected void onStop() {
        awaitingMicrophonePermission = false;
        stopOnLeave();
        status.hideProgress();
        super.onStop();
    }

    @Override protected void onDestroy() {
        destroyed = true;
        releaseClient();
        storage.shutdown();
        super.onDestroy();
    }
}
