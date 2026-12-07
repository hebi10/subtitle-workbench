package com.haebi.subtitle;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Spinner;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.util.Locale;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/** Fully app-managed Vosk model and file transcription, independent of Android SpeechRecognizer and OpenAI. */
public final class OfflineVoskActivity extends Activity {
    static final String EXTRA_ENTRY = "entry", EXTRA_MODEL = "localModelId", EXTRA_CHANGE_METHOD = "changeGenerationMethod";
    static final String ENTRY_MODELS = "models", ENTRY_FILE = "file";
    static final String EXTRA_DRAFT_ID = "fileDraftId", EXTRA_DRAFT_URI = "fileDraftUri",
            EXTRA_DRAFT_NAME = "fileDraftName", EXTRA_DRAFT_DURATION = "fileDraftDuration",
            EXTRA_DRAFT_SETTINGS = "fileDraftSettings";
    private static final int PICK_MEDIA = 603;

    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final AtomicBoolean cancelled = new AtomicBoolean();
    private OfflineModelInstaller installer;
    private FileGenerationSettings settings;
    private OfflineModelCatalog.Spec fileModel;
    private JSONObject draftSettings;
    private boolean managerOnly, fileEntry;
    private Spinner selection;
    private LinearLayout workflow;
    private TextView modelStatus, modelDetails, modelOperation, sourceStatus, status, captionPreview;
    private Button download, delete, cancelDownload, pick, switchMode, run, cancel, save;
    private Uri sourceUri;
    private String sourceName;
    private long sourceDurationMs;
    private String previousModelId;
    private LocalResult result;
    private CompletableFuture<String> saveJob;
    private boolean busy, destroyed, finishing;
    private boolean modelDownload, cancellable;
    private int lastProgress = -1;
    private String lastModelProgress = "";

    private static final class LocalResult {
        final Uri source;
        final String name;
        final long durationMs;
        final OfflineModelCatalog.Spec model;
        final JSONArray cues;

        LocalResult(Uri source, String name, long durationMs, OfflineModelCatalog.Spec model, JSONArray cues) {
            this.source = source;
            this.name = name;
            this.durationMs = durationMs;
            this.model = model;
            this.cues = cues;
        }
    }

    private static final class RetainedResult {
        final LocalResult result;
        final CompletableFuture<String> saveJob;

        RetainedResult(LocalResult result, CompletableFuture<String> saveJob) {
            this.result = result;
            this.saveJob = saveJob;
        }
    }

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        setTitle("자막라인 · 독립 로컬 AI");
        installer = new OfflineModelInstaller(this);
        settings = new FileGenerationSettings(this);
        String entry = getIntent().getStringExtra(EXTRA_ENTRY);
        managerOnly = ENTRY_MODELS.equals(entry);
        fileEntry = ENTRY_FILE.equals(entry);
        if (fileEntry) {
            try {
                fileModel = OfflineModelCatalog.byId(getIntent().getStringExtra(EXTRA_MODEL));
                String options = getIntent().getStringExtra(EXTRA_DRAFT_SETTINGS);
                if (options != null) draftSettings = new JSONObject(options);
            } catch (Exception error) { finish(); return; }
        }
        createView();
        restoreWork(saved);
        if (fileEntry && saved == null) {
            if (installer.installedModel(fileModel) == null) {
                status.setText("선택한 로컬 모델을 사용할 수 없습니다. 설정의 모델 관리에서 확인해 주세요.");
            } else if (draftSettings == null) {
                pickFile();
            } else {
                sourceUri = Uri.parse(getIntent().getStringExtra(EXTRA_DRAFT_URI));
                sourceName = getIntent().getStringExtra(EXTRA_DRAFT_NAME);
                sourceDurationMs = getIntent().getLongExtra(EXTRA_DRAFT_DURATION, 0L);
                if (sourceDurationMs <= 0 || !"content".equals(sourceUri.getScheme())) { finish(); return; }
                showSelectedFile();
                runTranscription();
            }
        }
    }

    private void restoreWork(Bundle saved) {
        if (saved != null && saved.getString("sourceUri") != null && saved.getLong("sourceDurationMs") > 0) {
            sourceUri = Uri.parse(saved.getString("sourceUri"));
            sourceName = saved.getString("sourceName", "선택한 미디어");
            sourceDurationMs = saved.getLong("sourceDurationMs");
            showSelectedFile();
            if (saved.getBoolean("fileWorkActive")) status.setText("파일 처리가 중단되었습니다. 처음부터 자막 생성을 시작할 수 있습니다.");
        }
        Object retained = getLastNonConfigurationInstance();
        if (retained instanceof RetainedResult) {
            RetainedResult previous = (RetainedResult) retained;
            result = previous.result;
            showTranscript();
            if (previous.saveJob != null) {
                observeSave(previous.saveJob);
                return;
            }
        }
        render();
    }

    @Override protected void onSaveInstanceState(Bundle saved) {
        super.onSaveInstanceState(saved);
        if (sourceUri != null) {
            saved.putString("sourceUri", sourceUri.toString());
            saved.putString("sourceName", sourceName);
            saved.putLong("sourceDurationMs", sourceDurationMs);
            saved.putBoolean("fileWorkActive", cancellable && !modelDownload);
        }
    }

    @Override public Object onRetainNonConfigurationInstance() {
        // The transcript can be too large for Activity saved state. Keep it in memory on recreation.
        return result == null ? null : new RetainedResult(result, saveJob);
    }

    private int dp(int amount) { return Math.round(getResources().getDisplayMetrics().density * amount); }

    private void createView() {
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(NativeDesignSystem.canvas(this));
        scroll.setOnApplyWindowInsetsListener((view, insets) -> {
            if (android.os.Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets bars = insets.getInsets(
                        android.view.WindowInsets.Type.systemBars() | android.view.WindowInsets.Type.displayCutout());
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
        NativeDesignSystem.header(root, "OFFLINE / LOCAL AI", managerOnly ? "로컬 AI 모델 관리" : "독립 로컬 AI 자막",
                "Vosk 언어 모델 설치 후 인터넷과 OpenAI API 키 없이 영상·음성을 전사합니다.", density);
        workflow = NativeDesignSystem.workflow(root, density, "모델", "파일", "전사");
        if (managerOnly) workflow.setVisibility(View.GONE);

        LinearLayout models = NativeDesignSystem.section(root, "01 / MODEL", "언어 모델 준비", density);
        if (fileEntry) models.setVisibility(View.GONE);
        selection = new Spinner(this);
        int offset = managerOnly ? 1 : 0;
        String[] choices = new String[OfflineModelCatalog.MODELS.length + offset];
        if (managerOnly) choices[0] = "영상에서 말하는 언어 선택";
        OfflineModelCatalog.Spec initialModel = settings.model();
        int initialPosition = 0;
        for (int index = 0; index < OfflineModelCatalog.MODELS.length; index++) {
            OfflineModelCatalog.Spec model = OfflineModelCatalog.MODELS[index];
            choices[index + offset] = model.title + " · 약 " + model.approximateMegabytes + "MB";
            if (model == initialModel) initialPosition = index + offset;
        }
        selection.setAdapter(new ArrayAdapter<String>(this, android.R.layout.simple_spinner_dropdown_item, choices) {
            @Override public boolean areAllItemsEnabled() { return !managerOnly; }
            @Override public boolean isEnabled(int position) { return !managerOnly || position > 0; }
        });
        selection.setSelection(initialPosition, false);
        previousModelId = selected() == null ? null : selected().id;
        selection.setContentDescription("언어 모델 선택");
        NativeDesignSystem.language(selection, density);
        models.addView(selection, new LinearLayout.LayoutParams(-1, -2));
        selection.setOnItemSelectedListener(new android.widget.AdapterView.OnItemSelectedListener() {
            @Override public void onItemSelected(android.widget.AdapterView<?> parent, View view, int position, long id) { selectModel(); }
            @Override public void onNothingSelected(android.widget.AdapterView<?> parent) { }
        });
        modelStatus = label(models, "", 14, false);
        NativeDesignSystem.statusPanel(modelStatus, density);
        download = button(models, managerOnly ? "모델 다운로드" : "선택 모델 다운로드·설치", true, this::downloadSelected);
        delete = button(models, "다운로드한 모델 삭제", false, this::requestDelete);
        NativeDesignSystem.pairActions(models, download, delete, density);
        modelDetails = NativeDesignSystem.helpDisclosure(models, "모델 상세·설치 조건",
                "선택한 언어 모델의 설치·용량·인식 특성을 확인합니다. 다운로드에는 네트워크 연결이 필요합니다.", density);
        modelOperation = label(models, "", 14, false);
        modelOperation.setVisibility(View.GONE);
        modelOperation.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        cancelDownload = button(models, "다운로드 중단", false, () -> cancelWork(modelOperation));
        cancelDownload.setVisibility(View.GONE);

        LinearLayout media = NativeDesignSystem.section(root, "02 / FILE", "영상·오디오 선택", density);
        if (managerOnly) media.setVisibility(View.GONE);
        sourceStatus = label(media, "선택한 영상·오디오가 없습니다.", 14, false);
        NativeDesignSystem.statusPanel(sourceStatus, density);
        pick = button(media, "영상·오디오 파일 선택", false, this::pickFile);
        switchMode = button(media, "방식 변경", false, () -> confirmUnsaved(() -> {
            setResult(RESULT_CANCELED, new Intent().putExtra(EXTRA_CHANGE_METHOD, true));
            finish();
        }));
        switchMode.setVisibility(View.GONE);
        if (fileEntry) label(media, "로컬 AI · " + fileModel.title, 13, false);
        label(media, "최대 60분 · 원본 파일은 그대로 유지", 13, false);
        NativeDesignSystem.helpDisclosure(media, "파일 길이·원본 안내",
                "오프라인 인식은 최대 60분 파일을 지원합니다. 기기 성능에 따라 처리 시간이 길어질 수 있습니다. 원본은 복사하지 않고 파일 선택기의 읽기 권한으로 미리보기와 연결합니다.", density);

        LinearLayout transcription = NativeDesignSystem.section(root, "03 / TRANSCRIPTION", "자막 생성·저장", density);
        if (managerOnly) transcription.setVisibility(View.GONE);
        run = button(transcription, fileEntry ? "자막 생성 시작" : "오프라인 음성 인식 시작", true, this::confirmNewTranscription);
        cancel = button(transcription, fileEntry ? "인식 중단" : "다운로드·인식 중단", false, () -> cancelWork(modelDownload ? modelOperation : status));
        cancel.setEnabled(false);
        NativeDesignSystem.pairActions(transcription, run, cancel, density);
        status = label(transcription, "언어 모델과 영상·오디오를 선택하세요.", 14, false);
        NativeDesignSystem.statusPanel(status, density);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        label(transcription, "인식된 자막", 15, true);
        captionPreview = label(transcription, "인식 결과는 이곳에 표시됩니다.", 14, false);
        NativeDesignSystem.transcriptPanel(captionPreview, density);
        save = button(transcription, "자막 저장 및 편집", true, this::save);
        save.setEnabled(false);
        label(transcription, "모델 설치만 인터넷이 필요하고 인식·저장은 기기 내부에서 진행됩니다. '중단'은 일시정지가 아니며 미완료 인식 결과는 저장되지 않습니다.", 13, false);
        NativeDesignSystem.helpDisclosure(transcription, "인식 품질·라이선스",
                "Vosk 소형 모델은 Whisper와 인식 정확도가 다릅니다. 한국어 소형 모델의 공개 Zeroth 테스트 WER는 28.1%입니다. 모델 다운로드에만 네트워크를 사용하며 음성 파일은 OpenAI로 전송하지 않습니다. 모델 라이선스: Apache-2.0.", density);
        button(root, "닫기", false, this::closeRequested);
    }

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
        LinearLayout.LayoutParams layout = new LinearLayout.LayoutParams(-1, -2);
        layout.topMargin = dp(8);
        root.addView(view, layout);
        return view;
    }

    private OfflineModelCatalog.Spec selected() {
        if (fileEntry) return fileModel;
        int index = selection.getSelectedItemPosition() - (managerOnly ? 1 : 0);
        return index < 0 || index >= OfflineModelCatalog.MODELS.length ? null : OfflineModelCatalog.MODELS[index];
    }

    private void selectModel() {
        if (fileEntry || busy || modelOperation == null) return;
        OfflineModelCatalog.Spec model = selected();
        if (model != null && !model.id.equals(previousModelId)) {
            try { settings.selectModel(model); }
            catch (IllegalArgumentException error) { showModelMessage(error.getMessage()); return; }
            previousModelId = model.id;
            modelOperation.setVisibility(View.GONE);
            if (hasUnsavedCaptions()) status.setText("언어 모델을 변경했습니다. 이전에 생성한 자막은 저장할 수 있습니다.");
        }
        render();
    }

    private void render() {
        if (selection == null || modelStatus == null) return;
        OfflineModelCatalog.Spec model = selected();
        File installed = model == null ? null : installer.installedModel(model);
        boolean damaged = model != null && installed == null && installer.hasLocalData(model);
        NativeDesignSystem.setWorkflowStep(workflow, installed == null ? 0 : sourceUri == null ? 1 : 2,
                getResources().getDisplayMetrics().density);
        modelStatus.setText(model == null ? "영상에서 말하는 언어의 모델을 선택해 주세요." : installed != null
                ? model.title + " 설치됨 · 저장 공간 " + (installer.installedSize(model) / (1024 * 1024)) + "MB 사용"
                : damaged
                    ? model.title + " 설치 정보가 손상되었습니다. 모델 삭제 후 다시 다운로드해 주세요."
                    : model.title + " 설치되지 않음 · 다운로드 약 " + model.approximateMegabytes + "MB\n설치 전 여유 공간 필요: "
                            + (model.minUsableBytes / (1024 * 1024)) + " MiB");
        if (model != null && modelDetails != null) {
            modelDetails.setText(model.description
                    + "\n모델 다운로드에는 인터넷과 기기 여유 공간이 필요합니다. SHA-256 검사를 통과한 설치 모델로만 인식하며, 이후 영상·음성 전사는 기기 내부에서 실행됩니다. 손상 시 삭제 후 재설치하세요. 파일은 OpenAI에 전송되지 않습니다.");
        }
        selection.setEnabled(!busy);
        download.setEnabled(!busy && model != null && installed == null && !damaged);
        delete.setEnabled(!busy && (installed != null || damaged));
        cancelDownload.setVisibility(managerOnly && modelDownload ? View.VISIBLE : View.GONE);
        pick.setEnabled(!busy && (!fileEntry || installed != null));
        switchMode.setEnabled(!busy);
        run.setEnabled(!busy && installed != null && sourceUri != null);
        cancel.setEnabled(busy && cancellable);
        save.setEnabled(!busy && hasUnsavedCaptions());
    }

    private void setBusy(boolean active) {
        busy = active;
        if (!active) {
            modelDownload = false;
            cancellable = false;
        }
        render();
    }

    private void cancelWork(TextView target) {
        if (!cancellable) return;
        cancelled.set(true);
        target.setText("중단 요청을 처리하고 있습니다…");
    }

    private void message(String text) {
        runOnUiThread(() -> { if (!destroyed) status.setText(text); });
    }

    private void showModelMessage(String text) {
        runOnUiThread(() -> {
            if (destroyed) return;
            modelOperation.setText(text);
            modelOperation.setVisibility(View.VISIBLE);
        });
    }

    private void progress(String title, long done, long total) {
        String text = title;
        if (OfflineModelInstaller.DOWNLOAD_PHASE.equals(title)) {
            text += " · " + (done / 1_000_000L) + " MB 받음";
            if (total > 0) text += " · " + Math.min(100, done * 100 / total) + "%";
        }
        if (!text.equals(lastModelProgress)) {
            lastModelProgress = text;
            showModelMessage(text);
        }
    }

    private void downloadSelected() {
        OfflineModelCatalog.Spec spec = selected();
        if (busy || spec == null || installer.installedModel(spec) != null) return;
        try { settings.selectModel(spec); }
        catch (IllegalArgumentException error) { showModelMessage(error.getMessage()); return; }
        lastModelProgress = "";
        cancelled.set(false);
        cancellable = true;
        modelDownload = true;
        setBusy(true);
        showModelMessage("모델을 다운로드합니다. Wi-Fi 사용을 권장합니다.");
        worker.execute(() -> {
            try {
                installer.download(spec, cancelled, this::progress);
                showModelMessage("SHA-256 검증 및 로컬 설치가 완료되었습니다. 인터넷 없이 전사할 수 있습니다.");
            } catch (InterruptedException error) {
                showModelMessage("다운로드를 중단했습니다. ‘모델 다운로드’를 눌러 다시 시도할 수 있습니다.");
            } catch (Exception error) {
                showModelMessage("모델 설치에 실패했습니다. " + readable(error) + " ‘모델 다운로드’를 눌러 다시 시도해 주세요.");
            } finally {
                runOnUiThread(() -> { if (!destroyed) setBusy(false); });
            }
        });
    }

    private void requestDelete() {
        if (busy) return;
        OfflineModelCatalog.Spec spec = selected();
        if (spec == null || !installer.hasLocalData(spec)) return;
        new AlertDialog.Builder(this).setTitle("로컬 AI 모델 삭제")
                .setMessage(spec.title + " 모델 파일을 기기에서 삭제합니다. 저장된 자막 작업은 유지됩니다.")
                .setNegativeButton("취소", null)
                .setPositiveButton("모델 삭제", (dialog, which) -> {
                    setBusy(true);
                    worker.execute(() -> {
                        try {
                            installer.delete(spec);
                            showModelMessage("모델을 삭제했습니다. 기존 자막 기록은 유지됩니다.");
                        } catch (Exception error) { showModelMessage("모델을 삭제하지 못했습니다: " + readable(error)); }
                        finally { runOnUiThread(() -> { if (!destroyed) setBusy(false); }); }
                    });
                }).show();
    }

    private void pickFile() {
        if (busy || managerOnly) return;
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).setType("*/*");
        intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{"audio/*", "video/*"});
        intent.putExtra(Intent.EXTRA_LOCAL_ONLY, true);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        try { startActivityForResult(intent, PICK_MEDIA); }
        catch (RuntimeException error) { status.setText("기기의 파일 선택기를 열 수 없습니다."); }
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != PICK_MEDIA) return;
        if (resultCode != RESULT_OK || data == null || data.getData() == null) {
            if (fileEntry && sourceUri == null) finish();
            else if (sourceUri != null) reportFileSelectionIssue("파일 선택을 취소했습니다.");
            return;
        }
        Uri candidate = data.getData();
        if (!"content".equals(candidate.getScheme())) {
            reportFileSelectionIssue("기기 파일 선택기에서 읽을 수 있는 영상·오디오를 선택해 주세요.");
            return;
        }
        if ((data.getFlags() & Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION) != 0) {
            try {
                getContentResolver().takePersistableUriPermission(candidate, Intent.FLAG_GRANT_READ_URI_PERMISSION);
            } catch (SecurityException ignored) { /* The provider may grant only temporary access. */ }
        }
        checkSelectedFile(candidate);
    }

    private void checkSelectedFile(Uri candidate) {
        cancelled.set(false);
        cancellable = true;
        switchMode.setVisibility(View.GONE);
        setBusy(true);
        status.setText("파일 길이와 음성 트랙을 확인하고 있습니다…");
        worker.execute(() -> {
            try {
                MediaChunks.Info info = new MediaChunks(getApplicationContext()).inspect(candidate, cancelled::get);
                if (!info.hasAudio) throw new IllegalArgumentException("음성 트랙이 있는 영상·오디오를 선택해 주세요.");
                if (info.durationMs > OfflineVoskTranscriber.MAX_FILE_US / 1000L) {
                    runOnUiThread(() -> {
                        if (destroyed || cancelled.get()) return;
                        reportFileSelectionIssue("로컬 AI는 최대 60분까지 지원합니다. 짧은 파일을 선택하거나 생성 방식을 변경해 주세요.");
                        switchMode.setVisibility(View.VISIBLE);
                    });
                    return;
                }
                runOnUiThread(() -> {
                    if (destroyed || cancelled.get()) return;
                    sourceUri = candidate;
                    sourceName = info.displayName;
                    sourceDurationMs = info.durationMs;
                    showSelectedFile();
                    showResultPreview("아직 이 파일의 인식 결과가 없습니다.");
                });
            } catch (InterruptedException | CancellationException error) {
                reportFileSelectionIssue("파일 확인을 중단했습니다. 다시 선택할 수 있습니다.");
            } catch (Exception error) {
                reportFileSelectionIssue("파일을 준비하지 못했습니다. " + readable(error));
            } finally { runOnUiThread(() -> { if (!destroyed) setBusy(false); }); }
        });
    }

    private void showSelectedFile() {
        sourceStatus.setText(getString(R.string.offline_file_summary, sourceName, durationLabel(sourceDurationMs)));
        status.setText("파일을 선택했습니다. 모델과 파일을 확인한 뒤 자막 생성을 시작하세요.");
    }

    private void reportFileSelectionIssue(String text) {
        runOnUiThread(() -> {
            if (!destroyed) status.setText(sourceUri == null ? text : text + " 기존에 준비한 파일을 유지합니다.");
        });
    }

    private static String durationLabel(long durationMs) {
        long seconds = durationMs / 1_000L;
        return String.format(Locale.ROOT, "%02d:%02d:%02d", seconds / 3600, seconds / 60 % 60, seconds % 60);
    }

    private void confirmNewTranscription() {
        if (!hasUnsavedCaptions()) { runTranscription(); return; }
        new AlertDialog.Builder(this).setTitle("새 자막을 생성할까요?")
                .setMessage("새 자막이 생성되면 이전에 저장하지 않은 자막을 교체합니다. 이전 자막을 보관하려면 먼저 ‘자막 저장 및 편집’을 눌러 주세요.")
                .setNegativeButton("이전 자막 유지", null)
                .setPositiveButton("새 자막 생성", (dialog, which) -> runTranscription()).show();
    }

    private void runTranscription() {
        if (busy || sourceUri == null) return;
        OfflineModelCatalog.Spec spec = selected();
        File model = spec == null ? null : installer.installedModel(spec);
        if (model == null) { status.setText("먼저 언어 모델을 다운로드해 주세요."); return; }
        Uri source = sourceUri;
        String name = sourceName;
        long durationMs = sourceDurationMs;
        lastProgress = -1;
        cancelled.set(false);
        cancellable = true;
        switchMode.setVisibility(View.GONE);
        setBusy(true);
        status.setText("음성을 받아쓰는 중입니다…");
        showResultPreview("음성을 받아쓰는 중입니다…");
        worker.execute(() -> {
            try {
                JSONArray transcript = new OfflineVoskTranscriber(getApplicationContext())
                        .run(source, model, cancelled, (text, percent, count) -> {
                            if (percent != lastProgress) {
                                lastProgress = percent;
                                message(text + " · " + percent + "% · 자막 " + count + "개");
                            }
                        });
                OfflineModelInstaller.requireNotCancelled(cancelled);
                runOnUiThread(() -> {
                    if (destroyed) return;
                    if (cancelled.get()) {
                        transcriptionFailed("로컬 음성 인식을 중단했습니다. 처음부터 다시 시작할 수 있습니다.");
                        return;
                    }
                    if (transcript.length() == 0) {
                        transcriptionFailed("음성이 인식되지 않았습니다. 파일의 음성과 모델 언어를 확인하거나 다른 파일로 다시 시도해 주세요.");
                        return;
                    }
                    result = new LocalResult(source, name, durationMs, spec, transcript);
                    showTranscript();
                    if (translatesDraft()) {
                        setBusy(false);
                        save();
                    }
                });
            } catch (InterruptedException error) {
                transcriptionFailed("로컬 음성 인식을 중단했습니다. 처음부터 다시 시작할 수 있습니다.");
            } catch (Exception error) {
                transcriptionFailed("로컬 음성 인식 실패: " + readable(error));
            } finally { runOnUiThread(() -> { if (!destroyed && saveJob == null) setBusy(false); }); }
        });
    }

    private boolean translatesDraft() {
        return draftSettings != null && draftSettings.optBoolean("translate", false);
    }

    private void showTranscript() {
        showResultPreview("아직 인식된 자막이 없습니다.");
        status.setText("로컬 음성 인식 완료 · 편집이 가능한 자막으로 저장할 수 있습니다.");
    }

    private boolean hasUnsavedCaptions() { return result != null && result.cues.length() > 0; }

    private void showResultPreview(String emptyText) {
        if (!hasUnsavedCaptions()) { captionPreview.setText(emptyText); return; }
        captionPreview.setText(result.name + " · " + result.model.title + "\n"
                + result.cues.length() + "개 자막을 생성했습니다.\n" + result.cues.optJSONObject(0).optString("original"));
    }

    private void transcriptionFailed(String text) {
        runOnUiThread(() -> {
            if (destroyed) return;
            showResultPreview("저장할 자막이 없습니다.");
            status.setText(hasUnsavedCaptions() ? text + " 이전에 생성한 자막은 저장할 수 있습니다." : text);
        });
    }

    private void save() {
        if (busy || !hasUnsavedCaptions()) return;
        LocalResult snapshot = result;
        String name = "오프라인 자막 · " + snapshot.model.title + " · " + (snapshot.name == null ? "음성" : snapshot.name);
        Context context = getApplicationContext();
        CompletableFuture<String> pending = new CompletableFuture<>();
        observeSave(pending);
        worker.execute(() -> {
            try {
                String id;
                try (JobStore store = new JobStore(context)) {
                    id = translatesDraft()
                            ? store.importOfflineCues(name, snapshot.cues, snapshot.source.toString(), snapshot.model,
                                    snapshot.durationMs, draftSettings)
                            : store.importOfflineCues(name, snapshot.cues, snapshot.source.toString(), snapshot.model, snapshot.durationMs);
                }
                String draftId = getIntent().getStringExtra(EXTRA_DRAFT_ID);
                if (draftId != null) {
                    try { new FileDraftMedia(context).clear(draftId); }
                    catch (RuntimeException ignored) { /* The saved job remains in the work list. */ }
                }
                pending.complete(id);
            } catch (Exception error) { pending.completeExceptionally(error); }
        });
    }

    private void observeSave(CompletableFuture<String> pending) {
        saveJob = pending;
        setBusy(true);
        status.setText("인식된 자막을 작업 기록에 저장 중…");
        pending.whenComplete((id, error) -> runOnUiThread(() -> {
            if (destroyed) return;
            saveJob = null;
            if (error != null) {
                status.setText(getString(R.string.offline_caption_save_failed, readable(error)));
                setBusy(false);
                return;
            }
            if (translatesDraft()) {
                try { JobService.start(this, id); }
                catch (RuntimeException ignored) { /* A visible MainActivity can recover the durable queued translation. */ }
            }
            setResult(RESULT_OK, new Intent().putExtra("jobId", id)
                    .putExtra(EXTRA_DRAFT_ID, getIntent().getStringExtra(EXTRA_DRAFT_ID)));
            finishing = true;
            finish();
        }));
    }

    private String readable(Throwable error) {
        String value = error.getMessage();
        return value == null || value.isEmpty() ? "기기의 저장 공간 또는 파일 형식을 확인해 주세요." :
                value.substring(0, Math.min(130, value.length()));
    }

    private void closeRequested() {
        if (busy) {
            if (cancellable) cancelWork(modelDownload ? modelOperation : status);
            return;
        }
        confirmUnsaved(this::finish);
    }

    private void confirmUnsaved(Runnable onConfirmed) {
        if (hasUnsavedCaptions() && !finishing) {
            new AlertDialog.Builder(this).setTitle("저장하지 않은 자막")
                    .setMessage("오프라인 인식 결과를 작업 기록에 저장하지 않고 닫을까요?")
                    .setNegativeButton("취소", null)
                    .setPositiveButton("저장 없이 닫기", (dialog, which) -> onConfirmed.run()).show();
        } else onConfirmed.run();
    }

    @Override public void onBackPressed() { closeRequested(); }

    @Override protected void onStop() {
        if (cancellable) cancelled.set(true);
        super.onStop();
    }

    @Override protected void onDestroy() {
        destroyed = true;
        cancelled.set(true);
        String draftId = getIntent().getStringExtra(EXTRA_DRAFT_ID);
        if (!isChangingConfigurations() && draftId != null) {
            if (saveJob == null) FileDraftMedia.releaseLocal(draftId);
            else saveJob.whenComplete((id, error) -> FileDraftMedia.releaseLocal(draftId));
        }
        if (saveJob == null) worker.shutdownNow();
        else worker.shutdown();
        super.onDestroy();
    }
}
