import { sortSubtitles, formatTimestamp, formatSrt, formatVtt, toSubtitleJson, sanitizeFileBase, speakerMarkedText, describeApiWorkload } from '../shared/core.js';
import { updateSubtitleTextAt, updateSubtitleTimingAt, updateSpeakerAt, canSplitSubtitle, splitSubtitleAt, mergeSubtitleWithNext } from '../shared/subtitle-editor.js';
import { createEditHistory, commitEdit, undoEdit, redoEdit } from '../shared/edit-history.js';
import { parseSubtitleFileText } from '../shared/subtitle-player.js';

const $ = (id) => document.getElementById(id);
const pending = new Map();
const pageSession = typeof crypto.randomUUID === 'function'
  ? crypto.randomUUID()
  : Array.from(crypto.getRandomValues(new Uint8Array(16)), (value) => value.toString(16).padStart(2, '0')).join('');
const PAGE_SIZE = 12;
const JOBS_PAGE_SIZE = 4;
const DEFAULT_TRANSLATION_MODEL = 'gpt-6-luna';
const DEFAULT_STT_MODEL = 'whisper-1';
const statusNames = { queued: '대기 중', running: '생성 중', paused: '일시정지', error: '처리 오류', completed: '완료' };
const languageNames = { auto: '자동 감지', ko: '한국어', en: '영어', ja: '일본어', zh: '중국어', es: '스페인어', fr: '프랑스어', de: '독일어' };
let serial = 0;
let jobs = [];
let current = null;
let history = createEditHistory();
const interruptedEdits = new Map();
let page = 0;
let selectedIndex = 0;
let revision = 0;
let savedRevision = 0;
let saveTimer;
let saveFlight;
let refreshing = false;
let timeStatusQueued = false;
let view = 'jobs';
let initialViewSet = false;
let navigationRevision = 0;
let subscriptionVerified = false;
let selectionRevision = 0;
let jobsPage = 0;
let jobsSearchQuery = '';
let jobsStatusFilter = 'all';
let jobsSortMode = 'priority';
let jobsMatchCount = 0;
let preparedJobId = '';
const jobCards = new Map();
let jobFingerprint = '';
let changingJob = false;
let refreshingResultId = null;
let settingsHydrated = false;
let settingsTouched = false;
let pendingDeletionId = '';
let resultExportInFlight = false;
let savedSettings = { sourceLanguage: 'auto', targetLanguage: 'ko', sttModel: DEFAULT_STT_MODEL, translate: true, translationModel: DEFAULT_TRANSLATION_MODEL };
const preparedEditors = new Map();
let connection = { hasKey: false, hasPersonalKey: false, cloudMode: 'personal', reviewRelay: { url: '', hasCode: false }, keyCheck: null };
let fileGeneration = { mode: 'unset', model: null };
let timeUi = null;
let fileGenerationRevision = 0;
let connectionModeDraft = null;
let relayDraftTouched = false;
let checkingConnection = false;
let changingConnection = false;
let connectionError = '';
const busyNodes = new WeakSet();
const jobActionsInFlight = new Set();
let fileDraft = null;
let draftOptions = null;
let draftRevision = 0;
let draftActionBusy = false;
let fileKeyFailed = false;
let shareArrival = false;
let recentFilesKey = '';
let reportedShareError = '';
let folderSearchRevision = 0;
let folderSearchTimer;
let localTranslationTrial = false;
let localModelCheck = null;
const localTranslationLanguages = ['ko', 'en', 'ja'];


export function nativeCall(method, params = {}) {
  return new Promise((resolve, reject) => {
    if (!window.Native?.postMessage) { reject(new Error('Android 앱에서 열어 주세요. 네이티브 연결을 찾을 수 없습니다.')); return; }
    const id = `web-${pageSession}-${++serial}`;
    const timeoutMs = ['checkConnection', 'checkPersonalFileKey'].includes(method) ? 65000
      : ['timeRefresh', 'timeLogin', 'timeCancel', 'timeCheckUpdate', 'timeBuy', 'timeDelete', 'timeTranslate', 'pickVideo', 'pickFileDraft', 'pickVideoFolder', 'registerPersonalKey', 'startFileDraft', 'prepareLocalTranslation', 'importSubtitles', 'export', 'preview'].includes(method) ? 600000 : 30000;
    const timeout = setTimeout(() => { pending.delete(id); reject(new Error('앱 응답이 지연되었습니다. 작업 목록을 새로고침한 뒤 다시 시도해 주세요.')); }, timeoutMs);
    pending.set(id, { resolve, reject, timeout });
    try { window.Native.postMessage(JSON.stringify({ id, method, params })); }
    catch (error) { clearTimeout(timeout); pending.delete(id); reject(error); }
  });
}

window.nativeResult = (response) => {
  const item = pending.get(response?.id);
  if (!item) return;
  clearTimeout(item.timeout);
  pending.delete(response.id);
  if (response.error) item.reject(new Error(typeof response.error === 'string' ? response.error : response.error.message || '앱 요청을 처리하지 못했습니다.'));
  else item.resolve(response.result);
};
window.onDeviceCaptionSaved = async (jobId, mode = '온디바이스') => {
  try {
    await refresh();
    const job = jobs.find(item => item.id === jobId) || (await nativeCall('loadJob', { jobId })).job;
    if (job?.status !== 'completed') {
      jobsPage = 0;
      await show('jobs');
      focusJob(jobId);
      message('원문 자막을 저장했습니다. 작업에서 번역 진행을 확인하세요.');
      return;
    }
    await openJob(jobId, 'results');
    const label = mode === '독립 로컬 AI' ? '로컬 AI 자막' : `${mode} 마이크 자막`;
    message(`${label}을 저장했습니다. 결과에서 편집하거나 내보내세요.`);
  } catch (error) {
    message('자막은 저장되었지만 결과 화면을 열지 못했습니다. 작업 목록을 확인하세요.', true);
  }
};
window.nativeEvent = (event) => {
  if (['fileDraftChanged', 'fileDraftPicked'].includes(event?.type)) shareArrival = true;
  if (event?.type === 'timeChanged' && refreshing) timeStatusQueued = true;
  if (event?.type === 'videoFolderChanged' && $('videoFolder').open) void searchVideoFolder();
  if (!timeUi && event?.type === 'openFileGenerationSettings') {
    void openSettings('fileGenerationSettings').catch((error) => message(error.message || String(error), true));
  }
  if (event?.type === 'subscription') {
    if (event.verified || subscriptionVerified) showSubscriptionStatus({ entitlementVerified: event.verified, verificationConfigured: true });
    return;
  }
  if (event?.type === 'error') message(event.message || event.error || '앱 작업을 처리하지 못했습니다.', true);
  else if (event?.type === 'notice') message(event.message || '작업 상태가 변경되었습니다.');
  if (!document.hidden) void refresh();
};
let playUpdatePolicy;
let playUpdateState = { action: '', busy: false, failed: false };
let playUpdateRequest = false;
let activeActions = 0;

function canConfirmPlayUpdate() {
  if (!playUpdatePolicy) return false;
  const input = document.activeElement?.matches('input, textarea, select, [contenteditable="true"]') === true;
  return playUpdatePolicy.canPresentPlayUpdate({
    ready: initialViewSet,
    visible: !document.hidden,
    view,
    input,
    blocking: activeActions > 0 || timeUi?.blocking() || Boolean(saveFlight || changingJob || refreshingResultId ||
      pendingDeletionId || resultExportInFlight || draftActionBusy || shareArrival || checkingConnection ||
      changingConnection || fileDraft || preparedJobId) || revision !== savedRevision ||
      jobs.some(job => ['queued', 'running'].includes(job.status)) ||
      [...document.querySelectorAll('dialog[open]')].some(dialog => dialog.id !== 'playUpdateDialog'),
  });
}

function renderPlayUpdate() {
  if (!playUpdatePolicy) return;
  const dialog = $('playUpdateDialog');
  const buttonLabel = canConfirmPlayUpdate() ? playUpdatePolicy.playUpdateActionLabel(playUpdateState.action) : '';
  const install = buttonLabel && playUpdateState.action === 'install';
  $('playUpdateInstall').hidden = !install;
  $('playUpdateInstallAction').disabled = playUpdateState.busy || playUpdateRequest;
  $('playUpdateInstallError').hidden = !playUpdateState.failed;
  if (buttonLabel && !install && typeof dialog.showModal === 'function') {
    $('playUpdateOfferAction').textContent = buttonLabel;
    $('playUpdateOfferAction').disabled = playUpdateState.busy || playUpdateRequest;
    $('playUpdateError').hidden = !playUpdateState.failed;
    if (!dialog.open) dialog.showModal();
  } else if (dialog.open) {
    dialog.close();
  }
}

function sendPlayUpdate(operation) {
  if (!playUpdateState.action || (operation === 'confirm' && (!canConfirmPlayUpdate() || playUpdateRequest))) return;
  if (operation === 'confirm') playUpdateRequest = true;
  const action = playUpdateState.action;
  if (operation === 'dismiss') {
    playUpdateState = { action: '', busy: false, failed: false };
  }
  renderPlayUpdate();
  void nativeCall('playUpdate', { operation, action }).catch(() => {}).finally(() => {
    playUpdateRequest = false;
    renderPlayUpdate();
  });
}

window.canConfirmPlayUpdate = canConfirmPlayUpdate;
window.androidPlayUpdate = (state) => {
  playUpdateState = state;
  renderPlayUpdate();
};
$('playUpdateOfferAction').addEventListener('click', () => sendPlayUpdate('confirm'));
$('playUpdateInstallAction').addEventListener('click', () => sendPlayUpdate('confirm'));
$('playUpdateLater').addEventListener('click', () => sendPlayUpdate('dismiss'));
$('playUpdateInstallLater').addEventListener('click', () => sendPlayUpdate('dismiss'));
$('playUpdateDialog').addEventListener('cancel', (event) => {
  event.preventDefault();
  sendPlayUpdate('dismiss');
});
document.addEventListener('focusin', () => requestAnimationFrame(renderPlayUpdate));

window.handleNativeBack = () => {
  if (timeUi?.back()) return true;
  if ($('playUpdateDialog').open) {
    sendPlayUpdate('dismiss');
    return true;
  }
  if (view === 'jobs') return false;
  void show(view === 'editor' ? 'results' : 'jobs').catch((error) => message(error.message || String(error), true));
  return true;
};

function message(text, error = false) {
  const notice = $('appMessage');
  notice.setAttribute('role', error ? 'alert' : 'status');
  notice.textContent = text;
  notice.classList.toggle('error', error);
  notice.hidden = !text;
  $('messageBar').hidden = !text;
}
function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function button(text, action, disabled = false) {
  const node = el('button', text);
  node.type = 'button'; node.disabled = disabled;
  node.addEventListener('click', () => run(node, action));
  return node;
}
function actionIcon(node, name) {
  const symbol = el('span', undefined, `es-icon es-icon--${name}`);
  symbol.setAttribute('aria-hidden', 'true');
  node.prepend(symbol);
  return node;
}
async function run(node, action) {
  if (busyNodes.has(node)) return;
  const wasDisabled = node.disabled;
  busyNodes.add(node);
  activeActions++;
  renderPlayUpdate();
  node.disabled = true;
  try { await action(); }
  catch (error) { message(error.message || String(error), true); }
  finally { activeActions--; renderPlayUpdate(); busyNodes.delete(node); if (node.isConnected) node.disabled = wasDisabled; syncEditorButtons(); syncJobsPagination(); syncConnection(); if (node.closest('#editorCueContext') || node.closest('.editor-primary-workspace')) updateEditorCueContext(); }
}
const editable = () => current?.status === 'completed';
const dirty = () => revision !== savedRevision;

async function show(next) {
  const navigation = ++navigationRevision;
  initialViewSet = true;
  if (view === 'editor' && next !== 'editor') await flushSave();
  if (navigation !== navigationRevision) return;
  if (next === 'results') await ensureResult();
  if (navigation !== navigationRevision) return;
  if (view === 'settings' && next !== 'settings') { $('reviewRelayCode').value = ''; $('apiKey').value = ''; }
  view = next;
  timeUi?.setView(next);
  renderPlayUpdate();
  void nativeCall('setAdScreen', { screen: next }).catch(() => {});
  document.body.classList.toggle('is-editor', next === 'editor');
  for (const name of ['video', 'jobs', 'results', 'editor', 'settings']) $(`${name}View`).hidden = name !== next;
  for (const name of ['Video', 'Jobs', 'Results', 'Settings']) {
    const selected = name.toLowerCase() === (next === 'editor' ? 'results' : next);
    if (selected) $(`nav${name}`).setAttribute('aria-current', 'page'); else $(`nav${name}`).removeAttribute('aria-current');
  }
  renderResults();
  updateFeedbackSpace();
  window.scrollTo(0, 0);
}
async function openSettings(section = 'apiSettings') {
  await show('settings');
  if (view !== 'settings') return;
  $(section).open = true;
  $(section).querySelector('summary').focus({ preventScroll: true });
  $(section).scrollIntoView({ block: 'start' });
}

async function releasePrivateSelection() {
  selectionRevision++;
  changingJob = false;
  $('resultJobSelector').disabled = false;
  pendingDeletionId = '';
  clearTimeout(saveTimer);
  if (dirty()) {
    // An expired session must not show or save the previous user's draft under another account.
    interruptedEdits.set(current.id, { owner: current.settings.accountId, history, selectedIndex, page });
    message('로그인이 만료되었습니다. 앱을 닫기 전에 같은 계정으로 로그인하고 작업을 열어 편집 내용을 저장하세요.', true);
  }
  current = null;
  savedRevision = revision = selectedIndex = page = 0;
  history = createEditHistory();
  $('cueSearch').value = $('cueJump').value = '';
  for (const id of ['editorName', 'editorCuePosition', 'editorCueTiming', 'editorCueText', 'editorCueOriginal', 'resultName', 'resultMeta']) {
    $(id).textContent = '';
  }
  renderCues();
  renderResults();
  if (view === 'editor') {
    void nativeCall('closeInlinePreview').catch(() => {});
    if (saveFlight) await saveFlight.catch(() => {});
    await show('jobs');
  }
}

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  const generationRevision = fileGenerationRevision;
  const mediaRevision = draftRevision;
  const enteredShare = shareArrival;
  try {
    const state = await nativeCall('status');
    if (state.paidEnabled === true && !timeUi) {
      const { createTimeUi } = await import('./time-account.js');
      timeUi = createTimeUi({
        nativeCall, message, refresh, renderPlayUpdate, formatDuration, formatSavedAt,
        changeDraft: (options) => {
          if (!draftOptions || draftActionBusy) return;
          Object.assign(draftOptions, options);
          rememberDraftChoices();
          syncFileDraft();
        },
        translate: submitTranslation,
      });
      timeUi.setView(view);
    }
    document.body.classList.remove('awaiting-status');
    if (state.settings) savedSettings = { ...savedSettings, ...state.settings };
    const firstStatus = !settingsHydrated;
    if (firstStatus) {
      settingsHydrated = true;
      if (!settingsTouched && state.settings) hydrateSettings(state.settings);
    }
    jobs = Array.isArray(state.jobs) ? state.jobs : [];
    timeUi?.update(state);
    if (timeUi && current && !timeUi.owns(current)) await releasePrivateSelection();
    const previousMode = connection.cloudMode;
    connection = {
      hasKey: Boolean(state.hasKey), hasPersonalKey: Boolean(state.hasPersonalKey ?? state.hasKey),
      cloudMode: state.cloudMode === 'relay' ? 'relay' : 'personal',
      reviewRelay: { url: typeof state.reviewRelay?.url === 'string' ? state.reviewRelay.url : '', hasCode: Boolean(state.reviewRelay?.hasCode) },
      keyCheck: state.keyCheck || null,
    };
    if (generationRevision === fileGenerationRevision) {
      fileGeneration = state.fileGeneration ?? {
        mode: connection.cloudMode === 'personal' && connection.hasPersonalKey ? 'personal' : 'unset',
        model: null,
      };
    }
    localTranslationTrial = state.localTranslationTrial === true;
    if (mediaRevision === draftRevision && state.fileDraft !== undefined) assignFileDraft(state.fileDraft);
    const shareError = state.fileDraftShareError || '';
    if (shareError && shareError !== reportedShareError) message(shareError, true);
    reportedShareError = shareError;
    if (previousMode !== connection.cloudMode) { $('reviewRelayCode').value = ''; $('apiKey').value = ''; connectionError = ''; }
    if (!relayDraftTouched) $('reviewRelayUrl').value = connection.reviewRelay.url;
    if (firstStatus) $('apiSettings').open = fileGeneration.mode === 'personal' && !connection.hasKey;
    syncConnection();
    const fingerprint = JSON.stringify([Boolean(timeUi), jobs, connection.hasKey, connection.cloudMode, connection.reviewRelay.url, savedSettings.translationModel, savedSettings.sttModel, pendingDeletionId]);
    if (fingerprint !== jobFingerprint) { renderJobs(); jobFingerprint = fingerprint; }
    if (current && !changingJob) {
      const latest = jobs.find((job) => job.id === current.id);
      if (latest) {
        const changed = current.status !== latest.status || current.completedChunks !== latest.completedChunks || current.stage !== latest.stage || current.progress?.lastSavedAt !== latest.progress?.lastSavedAt;
        const wasReadOnly = !editable();
        if (changed && wasReadOnly && !dirty()) {
          const selection = selectionRevision;
          refreshingResultId = latest.id; renderResults();
          try {
            const loaded = await nativeCall('loadJob', { jobId: latest.id });
            if (current?.id === latest.id && selection === selectionRevision && !changingJob && !dirty()) {
              // Completion and its final cues become editable together; a failed load stays read-only and retries next poll.
              current = loaded.job; history = createEditHistory(sortSubtitles(loaded.cues || [])); renderCues();
            }
          } finally { refreshingResultId = null; renderResults(); }
        } else current = latest;
        syncEditorButtons();
      }
    }
    if (enteredShare) {
      shareArrival = false;
      if (fileDraft && initialViewSet && view === 'editor') {
        message('공유한 동영상이 준비되었습니다. 영상 추가에서 확인하세요.');
      } else if (fileDraft) {
        await show('video');
        $('fileDraftHeading').focus();
      }
    }
    if (!initialViewSet) await show(fileDraft || !jobs.length ? 'video' : 'jobs');
    else if (view === 'results' && !current && !changingJob) await ensureResult();
    renderResults();
  } catch (error) { message(error.message, true); }
  finally {
    refreshing = false;
    if (timeStatusQueued && !document.hidden) { timeStatusQueued = false; void refresh(); }
    renderPlayUpdate();
    if (shareArrival && !enteredShare && !document.hidden) void refresh();
  }
}

function prioritizeJobAction(actions, job, ready) {
  const preferred = ready ? '생성 시작'
    : ['running', 'queued'].includes(job.status) ? '일시정지'
    : ['paused', 'error'].includes(job.status) ? '이어하기'
    : job.status === 'completed' ? '자막 편집' : '';
  const buttons = [...actions.querySelectorAll('button')];
  const available = (label) => buttons.find((node) => node.textContent.trim() === label && !node.disabled);
  const primary = available(preferred)
    || (['paused', 'error'].includes(job.status) ? available('API 설정 확인') : null);
  for (const node of buttons) {
    node.classList.toggle('primary', node === primary);
    node.classList.toggle('job-primary-action', node === primary);
  }
  if (primary) actions.prepend(primary);
}

function jobFilterState(job) {
  if (['running', 'queued'].includes(job.status)) return 'active';
  return isPrepared(job) ? 'ready' : job.status;
}

function filteredJobsForList() {
  const search = jobsSearchQuery.trim().toLocaleLowerCase('ko-KR');
  const entries = jobs.map((job, index) => ({ job, index }))
    .filter(({ job }) => String(job.name || '').toLocaleLowerCase('ko-KR').includes(search));
  const counts = { all: entries.length, active: 0, ready: 0, paused: 0, completed: 0, error: 0 };
  for (const { job } of entries) {
    const state = jobFilterState(job);
    if (Object.prototype.hasOwnProperty.call(counts, state)) counts[state]++;
  }
  for (const control of $('jobsQuickFilters').querySelectorAll('button')) {
    const state = control.dataset.jobFilter;
    const selected = state === jobsStatusFilter;
    control.setAttribute('aria-pressed', String(selected));
    control.hidden = !selected && !counts[state] && ['ready', 'paused'].includes(state);
    control.querySelector('.filter-count').textContent = counts[state];
  }
  const created = (job) => {
    const value = Number(job.createdAt);
    return Number.isFinite(value) && value > 0 ? value : null;
  };
  entries.sort((a, b) => {
    if (jobsSortMode === 'priority') return jobPriority(a.job) - jobPriority(b.job) || a.index - b.index;
    const first = created(a.job), second = created(b.job);
    if (first === null || second === null) return first === null && second === null ? a.index - b.index : first === null ? 1 : -1;
    const difference = jobsSortMode === 'newest' ? second - first : first - second;
    return difference || a.index - b.index;
  });
  return entries.map(({ job }) => job).filter(job => jobsStatusFilter === 'all' || jobFilterState(job) === jobsStatusFilter);
}

function jobVisualMark(job, ready = false) {
  const mark = el('span', undefined, 'job-visual-mark');
  mark.setAttribute('aria-hidden', 'true');
  mark.dataset.phase = ready ? 'ready' : job.status;
  mark.append(el('span', undefined, 'es-icon es-icon--' + (job.uri ? 'video' : 'results')));
  return mark;
}

function renderJobs() {
  const focused = document.activeElement;
  const focusedJobId = focused?.closest('.job')?.dataset.jobId;
  const focusedButtonLabel = focused?.tagName === 'BUTTON' ? focused.textContent : null;
  const focusedSummary = focused?.matches('.job-inspection > summary');
  const list = $('jobList');
  const existing = jobCards;
  const ordered = [...jobs].sort((a, b) => jobPriority(a) - jobPriority(b));
  const matches = filteredJobsForList();
  jobsMatchCount = matches.length;
  const hasCriteria = Boolean(jobsSearchQuery.trim()) || jobsStatusFilter !== 'all';
  $('jobsMatchCount').hidden = !hasCriteria;
  $('jobsMatchCount').textContent = `일치하는 작업 ${jobsMatchCount}개 / 전체 ${jobs.length}개`;
  const activeCount = jobs.filter((job) => ['running', 'queued'].includes(job.status)).length;
  const preparedCount = jobs.filter(isPrepared).length;
  const pausedCount = jobs.filter((job) => job.status === 'paused' && !isPrepared(job)).length;
  const completedCount = jobs.filter((job) => job.status === 'completed').length;
  const attentionCount = jobs.filter((job) => job.status === 'error').length;
  const summary = `전체 ${jobs.length}개 · 진행 ${activeCount} · 준비 ${preparedCount} · 일시정지 ${pausedCount} · 완료 ${completedCount}${attentionCount ? ` · 오류 ${attentionCount}` : ''}`;
  if ($('jobsSummary').textContent !== summary) $('jobsSummary').textContent = summary;
  const nextNodes = [];
  if (!jobs.length) nextNodes.push(el('p', '아직 작업이 없습니다. 영상을 선택하거나 자막 파일을 불러오세요.', 'empty'));
  for (const job of ordered) {
    const old = existing.get(job.id);
    const ready = isPrepared(job);
    const paid = timeUi && job.settings?.transcriptionEngine === 'paid';
    const sameDestination = matchesJobDestination(job);
    const requiresCloud = job.requiresCloud !== false;
    const canRun = !requiresCloud || (connection.hasKey && sameDestination);
    const renderKey = JSON.stringify([Boolean(timeUi), job, connection.hasKey, connection.cloudMode, connection.reviewRelay.url, savedSettings.translationModel, savedSettings.sttModel, jobActionsInFlight.has(job.id), pendingDeletionId === job.id]);
    if (old && (old.dataset.renderKey === renderKey || (!timeUi && ready && old.dataset.prepared === 'true'))) {
      if (ready && !timeUi) {
        old.querySelector('h3').textContent = job.name;
        old.querySelector('.job-meta-text').textContent = formatDuration(job.durationMs);
        old.querySelector('.prepared-summary').textContent = settingsSummary(job.settings || {});
        old.querySelector('.job-ready-note').textContent = jobTransmissionNotice(job);
        old.querySelector('.job-workload-detail').textContent = jobWorkloadDetail(job);
        const mismatch = old.querySelector('.job-destination-warning');
        mismatch.hidden = sameDestination;
        mismatch.textContent = jobDestinationWarning(job);
        const settings = job.settings || {};
        const settingDetails = {
          '원본 언어': languageNames[settings.sourceLanguage] || settings.sourceLanguage || '자동 감지',
          '번역 언어': settings.translate === false ? '번역 안 함' : languageNames[settings.targetLanguage] || settings.targetLanguage || '한국어',
          '번역 모델': settings.translate === false ? '번역 안 함' : settings.translationModel || '기존 작업 설정',
          '음성 인식': settings.sttModel || DEFAULT_STT_MODEL,
        };
        for (const line of old.querySelectorAll('.job-details > div')) line.querySelector('dd').textContent = settingDetails[line.querySelector('dt').textContent];
        old.querySelectorAll('button').forEach((node) => {
          if (!busyNodes.has(node)) node.disabled = jobActionsInFlight.has(job.id) || (node.dataset.needsKey === 'true' && (!connection.hasKey || !sameDestination));
        });
        const actions = old.querySelector('.job-actions');
        const settingsAction = [...actions.querySelectorAll('button')].find((node) => node.textContent.trim() === 'API 설정 확인');
        if ((!connection.hasKey || !sameDestination) && !settingsAction) {
          actions.append(button('API 설정 확인', () => openSettings(), jobActionsInFlight.has(job.id)));
        } else if (connection.hasKey && sameDestination && settingsAction) {
          settingsAction.remove();
        }
        prioritizeJobAction(actions, job, true);
      }
      nextNodes.push(old);
      continue;
    }
    const article = el('article', undefined, 'job');
    article.dataset.jobId = job.id; article.dataset.status = job.status; article.dataset.renderKey = renderKey; article.dataset.prepared = String(ready); article.tabIndex = -1;
    const cardHeading = el('div', undefined, 'job-card-heading');
    cardHeading.append(jobVisualMark(job, ready), el('h3', job.name));
    const state = el('div', undefined, 'job-state');
    const total = Number(job.totalChunks) || 0;
    const done = Number(job.completedChunks) || 0;
    const settings = job.settings || {};
    const detail = job.progress || {};
    const durationMs = nonnegative(job.durationMs);
    const badge = el('span', ready ? '준비됨' : statusNames[job.status] || job.status, 'job-status-badge');
    badge.dataset.phase = ready ? 'ready' : job.status;
    const count = Number.isSafeInteger(job.cueCount) && job.cueCount >= 0 ? `자막 ${job.cueCount}개` : '자막 수 확인 중';
    const meta = el('span', ready ? formatDuration(durationMs) : `${count} · ${formatDuration(durationMs)}`, 'job-meta-text');
    state.append(badge, meta);
    cardHeading.append(state);
    article.append(cardHeading);
    const measured = typeof detail.percent === 'number' && Number.isFinite(detail.percent);
    const percent = job.status === 'completed' ? 100 : Math.min(100, Math.max(0, measured ? detail.percent : total ? done / total * 100 : 0));
    const progress = el('progress'); progress.max = 100; progress.value = percent;
    progress.setAttribute('aria-label', `${job.name} 처리 진행률`);
    if (!ready && job.status !== 'completed') {
      const label = el('div', undefined, 'job-progress-label');
      const progressContext = el('div', undefined, 'job-progress-context');
      progressContext.append(el('span', measured ? '저장된 결과 기준' : '저장 완료 구간 기준'));
      const processedMs = nonnegative(detail.processedMs);
      progressContext.append(el('p', typeof detail.processedMs === 'number' ? `처리 완료 ${formatDuration(processedMs)} / ${formatDuration(durationMs)}` : '저장된 결과를 확인하고 있습니다.', 'job-processed-note hint'));
      label.append(progressContext, el('strong', `${Number(percent.toFixed(1))}%`));
      article.append(label, progress);
    }
    const details = el('dl', undefined, 'job-details');
    const row = (label, value) => { const line = el('div'); line.append(el('dt', label), el('dd', value)); details.append(line); };
    if (ready) {
      row('원본 언어', languageNames[settings.sourceLanguage] || settings.sourceLanguage || '자동 감지');
      row('번역 언어', settings.translate === false ? '번역 안 함' : languageNames[settings.targetLanguage] || settings.targetLanguage || '한국어');
    } else {
      if (total) row('처리 구간', `${done} / ${total}`);
      if (detail.currentChunk) row('현재 구간', `${Math.min(total || detail.currentChunk, detail.currentChunk)} / ${total}`);
      if (typeof detail.transcribedChunks === 'number') row('저장 결과', `전사 ${detail.transcribedChunks} / ${total} · ${settings.translate === false ? '번역 안 함' : `번역 ${nonnegative(detail.translatedChunks)} / ${total}`}`);
      if (nonnegative(detail.batchTotal)) row('현재 번역', `${nonnegative(detail.batchCompleted)} / ${detail.batchTotal}묶음 저장`);
      if (['extracting', 'extract'].includes(job.stage) && job.status === 'running') row('오디오 추출', typeof detail.extractionPercent === 'number' && Number.isFinite(detail.extractionPercent) ? `${Math.max(0, Math.min(100, detail.extractionPercent))}%` : '진행률을 기다리는 중');
      if (typeof detail.elapsedMs === 'number') row('경과 시간', formatDuration(detail.elapsedMs));
      row('마지막 저장', detail.lastSavedAt ? formatSavedAt(detail.lastSavedAt) : done ? '저장 시각 기록 없음' : '아직 저장된 결과 없음');
    }
    if (timeUi) {
      if (!ready) row('번역 언어', settings.translate ? timeUi.language(settings.targetLanguage) : '번역 안 함');
      if (paid) row('이용 시간', settings.released ? '반환 처리됨' : job.status === 'completed' ? '사용 완료' : '처리 중');
    } else {
      row('음성 인식', settings._offlineModelId || settings.sttModel || DEFAULT_STT_MODEL);
      row('번역 모델', settings.translate === false ? '번역 안 함' : settings.translationModel || '기존 작업 설정');
    }
    const inspection = el('details', undefined, 'job-inspection');
    inspection.append(el('summary', ready && !timeUi ? '처리 설정 · 비용 안내' : '처리 상세'), details);
    inspection.open = Boolean(old?.querySelector('.job-inspection')?.open);
    if (job.stage && job.status === 'running') {
      const stage = el('p', undefined, 'job-live-stage hint');
      if (['transcribing', 'translating', 'transcribe', 'translate'].includes(job.stage)) {
        const spinner = el('span', undefined, 'job-stage-spinner');
        spinner.setAttribute('aria-hidden', 'true');
        stage.append(spinner);
      }
      stage.append(el('span', detail.message || stageLabel(job.stage)));
      stage.setAttribute('role', 'status');
      article.append(stage);
    }
    if (ready && !timeUi) {
      article.append(el('p', settingsSummary(settings), 'prepared-summary hint'));
      article.append(el('p', jobTransmissionNotice(job), 'job-ready-note'));
    }
    if (timeUi && !paid && job.status !== 'completed') {
      article.append(el('p', '이전 버전에서 시작한 작업입니다. 저장된 자막은 확인하고 내보낼 수 있습니다. 새로 생성하려면 영상을 다시 선택하세요.', 'hint'));
    } else if (!timeUi && (ready || ['paused', 'error'].includes(job.status))) {
      if (!ready) inspection.append(el('p', jobTransmissionNotice(job), 'job-ready-note'));
      inspection.append(el('p', jobWorkloadDetail(job), 'job-workload-detail hint'));
      const warning = el('p', jobDestinationWarning(job), 'job-destination-warning hint');
      warning.hidden = sameDestination;
      article.append(warning);
    }
    if ((!timeUi || (paid && !settings.released)) && !ready && ['paused', 'error'].includes(job.status)) inspection.append(el('p', '저장된 결과를 유지하고 남은 구간부터 이어갑니다.', 'hint'));
    if (job.error) article.append(el('p', job.error, 'job-error'));
    const actions = el('div', undefined, 'job-actions');
    const secondaryActions = el('div', undefined, 'job-secondary-actions');
    secondaryActions.setAttribute('role', 'group');
    secondaryActions.setAttribute('aria-label', '완료 작업의 파일 저장 및 기록 관리');
    if (!ready) {
      const open = actionIcon(button(job.status === 'completed' ? '자막 편집' : '자막 보기', () => openJob(job.id)), 'edit');
      if (job.status === 'completed') open.classList.add('primary');
      actions.append(open);
      actions.append(button('결과 보기', () => openJob(job.id, 'results')));
    }
    if (job.status === 'completed') {
      secondaryActions.append(actionIcon(button('SRT 저장', () => exportJob(job.id), jobActionsInFlight.has(job.id)), 'download'));
      const more = el('details', undefined, 'job-more');
      more.append(el('summary', '더보기'));
      more.open = pendingDeletionId === job.id || Boolean(old?.querySelector('.job-more')?.open);
      secondaryActions.append(more);
      if (pendingDeletionId === job.id) {
        const confirmation = el('p', '저장된 자막과 작업 기록을 삭제합니다. 원본 영상은 삭제하지 않습니다.', 'hint delete-warning');
        more.append(confirmation);
        const remove = button('삭제 확인', () => deleteCompletedJob(job.id), jobActionsInFlight.has(job.id));
        remove.classList.add('danger'); more.append(remove);
        more.append(button('취소', () => {
          pendingDeletionId = '';
          renderJobs();
          focusJobAction(job.id, '기록 삭제');
        }));
      } else {
        const request = button('기록 삭제', () => {
          pendingDeletionId = job.id;
          renderJobs();
          focusJobAction(job.id, '삭제 확인');
        });
        request.classList.add('danger');
        more.append(request);
      }
    }
    if ((!timeUi || paid) && ['running', 'queued'].includes(job.status)) {
      const pause = button('일시정지', () => runJobAction(job.id, async () => { await nativeCall('pause', { jobId: job.id }); await refresh(); }), jobActionsInFlight.has(job.id));
      pause.classList.add('primary');
      actions.append(actionIcon(pause, 'stop'));
    }
    if (timeUi && ['paused', 'error'].includes(job.status)) {
      if (paid && !settings.released) {
        actions.append(actionIcon(button('이어하기', () => runJobAction(job.id, () => timeUi.resume(job)), jobActionsInFlight.has(job.id)), 'play'));
        actions.append(button('작업 취소', () => timeUi.cancel(job), jobActionsInFlight.has(job.id)));
      } else if (ready) {
        actions.append(button('영상 다시 선택', () => show('video')));
      }
    } else if (['paused', 'error'].includes(job.status)) {
      const translationOnly = job.settings?.transcriptionEngine === 'local' || !requiresCloud;
      const startLabel = ready ? '생성 시작' : translationOnly ? '번역만 다시 시도' : '이어하기';
      const start = button(startLabel, () => resumeJob(job.id), !canRun || jobActionsInFlight.has(job.id));
      start.dataset.needsKey = String(requiresCloud);
      if (ready || job.status === 'paused' || (job.status === 'error' && canRun)) start.classList.add('primary');
      actions.append(actionIcon(start, 'play'));
      const selectedModel = savedSettings.translationModel;
      if (!ready && requiresCloud && settings.translationEngine !== 'local' && settings.translate !== false && settings.translationModel && selectedModel !== settings.translationModel) {
        inspection.append(el('p', `저장된 모델: ${selectedModel}. 이 모델로 이어하면 남은 번역에만 적용됩니다.`, 'hint job-model-note'));
        inspection.append(button('현재 모델로 이어하기', () => resumeJob(job.id, selectedModel), !connection.hasKey || !sameDestination || jobActionsInFlight.has(job.id)));
      }
      if (requiresCloud && (!canRun || job.status === 'error')) {
        const settingsButton = button('API 설정 확인', () => openSettings());
        if (!connection.hasKey || !sameDestination) settingsButton.classList.add('primary');
        actions.append(settingsButton);
      }
    }
    prioritizeJobAction(actions, job, ready);
    article.append(actions);
    if (job.status === 'completed') article.append(secondaryActions);
    if (ready && !timeUi) article.append(preparationEditor(job));
    if (job.status === 'completed') secondaryActions.insertBefore(inspection, secondaryActions.querySelector('.job-more'));
    else article.append(inspection);
    nextNodes.push(article);
  }
  for (const node of nextNodes) if (node.dataset.jobId) jobCards.set(node.dataset.jobId, node);
  for (const id of jobCards.keys()) if (!jobs.some((job) => job.id === id)) jobCards.delete(id);
  const prepared = timeUi ? [] : ordered.filter(isPrepared);
  if (!prepared.some((job) => job.id === preparedJobId)) preparedJobId = prepared[0]?.id || '';
  updateSelector($('preparedJobSelector'), prepared, preparedJobId);
  $('preparedJobLabel').hidden = prepared.length < 2;
  $('preparedJobsHeading').hidden = prepared.length === 0;
  $('preparedJobs').hidden = !preparedJobId;
  reconcileChildren($('preparedJobs'), preparedJobId ? [jobCards.get(preparedJobId)] : []);
  const pages = Math.max(1, Math.ceil(matches.length / JOBS_PAGE_SIZE));
  jobsPage = Math.max(0, Math.min(jobsPage, pages - 1));
  const visibleJobs = matches.slice(jobsPage * JOBS_PAGE_SIZE, (jobsPage + 1) * JOBS_PAGE_SIZE);
  const visibleNodes = visibleJobs.map((job) => {
    if (timeUi || !isPrepared(job)) return jobCards.get(job.id);
    const summary = el('article', undefined, 'job prepared-link'); summary.dataset.jobId = job.id; summary.tabIndex = -1;
    const heading = el('div', undefined, 'job-card-heading');
    heading.append(jobVisualMark(job, true), el('h3', job.name));
    const preparedState = el('div', undefined, 'job-state');
    const preparedBadge = el('span', '준비됨', 'job-status-badge');
    preparedBadge.dataset.phase = 'ready';
    preparedState.append(preparedBadge, el('span', formatDuration(job.durationMs), 'job-meta-text'));
    heading.append(preparedState);
    summary.append(heading);
    const actions = el('div', undefined, 'job-actions');
    const review = actionIcon(button('준비 확인', () => openPrepared(job.id)), 'play');
    review.classList.add('primary', 'job-primary-action');
    actions.append(review);
    summary.append(actions);
    return summary;
  });
  if (!visibleNodes.length) {
    const empty = el('div', undefined, 'empty');
    if (jobs.length) empty.append(el('p', '검색 또는 상태 필터와 일치하는 작업이 없습니다.'));
    else empty.append(el('p', '아직 작업이 없습니다.'), button('영상 추가', () => show('video')));
    visibleNodes.push(empty);
  }
  reconcileChildren(list, visibleNodes);
  syncJobsPagination();
  for (const id of preparedEditors.keys()) if (!prepared.some((job) => job.id === id)) preparedEditors.delete(id);
  if (focusedJobId && document.activeElement !== focused) {
    const restoredJob = Array.from(document.querySelectorAll('.job')).find((node) => node.dataset.jobId === focusedJobId && !node.closest('[hidden]'));
    const restored = focused.isConnected ? focused : focusedSummary ? restoredJob?.querySelector('.job-inspection > summary') : Array.from(restoredJob?.querySelectorAll('button') || []).find((node) => node.textContent === focusedButtonLabel && !node.disabled);
    if (restored) restored.focus({ preventScroll: true });
    else if (!focused.isConnected) $('jobsBrowse').querySelector('summary').focus({ preventScroll: true });
  }
}
function syncJobsPagination() {
  const pages = Math.max(1, Math.ceil(jobsMatchCount / JOBS_PAGE_SIZE));
  $('jobsPageInfo').closest('nav').hidden = pages <= 1;
  $('jobsPageInfo').textContent = `${jobsPage + 1} / ${pages} · ${jobsMatchCount}개`;
  $('prevJobs').disabled = jobsPage === 0;
  $('nextJobs').disabled = jobsPage >= pages - 1;
}
function reconcileChildren(list, nextNodes) {
  // Move existing cards without replacing an active IME draft or expanded controls.
  let cursor = list.firstChild;
  for (const node of nextNodes) {
    if (node !== cursor) list.insertBefore(node, cursor);
    cursor = node.nextSibling;
  }
  while (cursor) { const next = cursor.nextSibling; cursor.remove(); cursor = next; }
}
function updateSelector(select, items, selected) {
  const signature = JSON.stringify(items.map((job) => [job.id, job.name, job.status, job.stage]));
  if (select.dataset.options !== signature) {
    select.replaceChildren(...items.map((job) => { const option = el('option', `${job.name} · ${isPrepared(job) ? '준비됨' : statusNames[job.status] || job.status}`); option.value = job.id; return option; }));
    select.dataset.options = signature;
  }
  select.value = selected || '';
}
function isPrepared(job) { return job?.status === 'paused' && job.stage === 'ready'; }
function jobPriority(job) { return ['running', 'queued'].includes(job.status) ? 0 : isPrepared(job) ? 1 : job.status === 'completed' ? 3 : 2; }
function settingsSummary(settings) {
  return `${settings.sttModel || DEFAULT_STT_MODEL} · ${languageNames[settings.sourceLanguage] || settings.sourceLanguage || '자동 감지'} → ${settings.translate === false ? '번역 안 함' : languageNames[settings.targetLanguage] || settings.targetLanguage || '한국어'}`;
}
function focusJob(jobId) {
  const node = Array.from(document.querySelectorAll('.job')).find((row) => row.dataset.jobId === jobId && !row.closest('[hidden]'));
  node?.focus({ preventScroll: true }); node?.scrollIntoView({ block: 'start' });
}
function focusJobAction(jobId, label) {
  const card = jobCards.get(jobId);
  const action = [...(card?.querySelectorAll('button') || [])].find((node) => node.textContent.trim() === label);
  if (action && action.isConnected && !action.disabled) action.focus({ preventScroll: true });
}
async function openPrepared(jobId) {
  preparedJobId = jobId; renderJobs(); await show('video');
  if (view === 'video') focusJob(jobId);
}
function preparationEditor(job) {
  if (preparedEditors.has(job.id)) return preparedEditors.get(job.id).node;
  const node = el('details', undefined, 'prepared-editor'); node.append(el('summary', '준비 설정 변경'));
  const form = el('form', undefined, 'prepared-settings');
  const draft = { node, form, saved: { ...job.settings }, dirty: false };
  const status = el('p', '이 작업에만 적용됩니다. 다음 영상의 기본 설정은 바뀌지 않습니다.', 'hint'); status.setAttribute('role', 'status');
  for (const [name, text] of [['sourceLanguage', '원본 언어'], ['sttModel', '음성 인식 모델'], ['translate', '자막 번역하기'], ['targetLanguage', '번역 언어'], ['translationModel', '번역 모델']]) {
    const label = el('label', text, name === 'translate' ? 'check-label' : undefined);
    const input = $(name).cloneNode(true); input.removeAttribute('id'); input.name = name;
    if (name === 'translate') label.prepend(input); else label.append(input);
    form.append(label);
  }
  const read = () => ({ sourceLanguage: form.elements.sourceLanguage.value, sttModel: form.elements.sttModel.value, targetLanguage: form.elements.targetLanguage.value, translate: form.elements.translate.checked, translationModel: form.elements.translationModel.value.trim() || DEFAULT_TRANSLATION_MODEL });
  const sync = () => {
    form.elements.targetLanguage.disabled = !form.elements.translate.checked;
    form.elements.translationModel.disabled = !form.elements.translate.checked;
  };
  const hydrate = (settings) => {
    for (const name of ['sourceLanguage', 'sttModel', 'targetLanguage', 'translationModel']) {
      const input = form.elements[name];
      if (input.tagName === 'SELECT' && !Array.from(input.options).some((option) => option.value === settings[name])) { const option = el('option', settings[name]); option.value = settings[name]; input.append(option); }
      input.value = settings[name] || (name === 'translationModel' ? DEFAULT_TRANSLATION_MODEL : name === 'sttModel' ? DEFAULT_STT_MODEL : name === 'sourceLanguage' ? 'auto' : 'ko');
    }
    form.elements.translate.checked = settings.translate !== false; sync(); draft.dirty = false;
  };
  const controls = el('div', undefined, 'settings-actions');
  const submit = el('button', '이 작업에 적용'); submit.type = 'submit';
  controls.append(submit, button('변경 취소', () => { hydrate(draft.saved); status.textContent = '변경을 취소하고 저장된 준비 설정을 불러왔습니다.'; }));
  form.append(controls, status); node.append(form);
  form.addEventListener('input', () => { draft.dirty = !sameSettings(read(), draft.saved); status.textContent = draft.dirty ? '아직 적용하지 않은 변경이 있습니다. 생성 전에 이 작업에 적용해 주세요.' : '저장된 준비 설정과 같습니다.'; sync(); });
  form.addEventListener('change', () => { draft.dirty = !sameSettings(read(), draft.saved); status.textContent = draft.dirty ? '아직 적용하지 않은 변경이 있습니다. 생성 전에 이 작업에 적용해 주세요.' : '저장된 준비 설정과 같습니다.'; sync(); });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void run(event.submitter, () => runJobAction(job.id, async () => {
      const settings = read(); status.textContent = '준비 설정을 저장하고 있습니다…';
      try {
        const updated = await nativeCall('updatePreparedSettings', { jobId: job.id, settings });
        draft.saved = { ...(updated.settings || settings) };
        // A response must not erase changes typed while the save was in flight.
        draft.dirty = !sameSettings(read(), draft.saved);
        status.textContent = draft.dirty ? '준비 설정을 저장했습니다. 그 뒤 입력한 변경은 아직 적용하지 않았습니다.' : '이 작업의 준비 설정을 저장했습니다.';
        await refresh();
      } catch (error) { status.textContent = '준비 설정을 저장하지 못했습니다. 입력은 유지됩니다. 다시 적용해 주세요.'; throw error; }
    }));
  });
  const sourceActions = el('div', undefined, 'job-actions');
  sourceActions.append(button('다른 영상 선택', () => runJobAction(job.id, async () => {
    const result = await nativeCall('pickVideo', { settings: draft.saved, replaceJobId: job.id, cloudMode: jobDestination(job).mode });
    if (!result) { message('영상 선택을 취소했습니다. 기존 준비 작업을 유지합니다.'); return; }
    await refresh(); focusJob(job.id); message('준비 영상을 변경했습니다. 설정을 확인하고 생성을 시작해 주세요.');
  })));
  const confirmation = el('div', undefined, 'prepared-cancel'); confirmation.hidden = true;
  confirmation.append(el('p', '아직 생성을 시작하지 않은 준비 작업을 취소할까요? 원본 영상은 유지됩니다.', 'hint'));
  const cancel = button('준비 취소', () => { confirmation.hidden = false; confirmation.querySelector('button').focus(); });
  const keep = button('준비 유지', () => { confirmation.hidden = true; cancel.focus(); });
  confirmation.append(keep, button('준비 취소 확인', () => runJobAction(job.id, async () => {
    await nativeCall('cancelPrepared', { jobId: job.id }); await refresh(); $('pickVideo').focus(); message('준비 작업을 취소했습니다.');
  })));
  sourceActions.append(cancel); node.append(sourceActions, confirmation); preparedEditors.set(job.id, draft); hydrate(draft.saved);
  return node;
}
async function runJobAction(jobId, action) {
  if (jobActionsInFlight.has(jobId)) return;
  jobActionsInFlight.add(jobId);
  renderJobs();
  try { await action(); }
  finally { jobActionsInFlight.delete(jobId); renderJobs(); }
}
async function resumeJob(jobId, translationModel) {
  const job = jobs.find((item) => item.id === jobId);
  if (!matchesJobDestination(job)) throw new Error(jobDestinationWarning(job));
  const startingPrepared = isPrepared(job);
  const preparation = preparedEditors.get(jobId);
  if (preparation?.dirty) {
    preparation.node.open = true;
    preparation.form.elements.sourceLanguage.focus();
    throw new Error('아직 적용하지 않은 준비 설정이 있습니다. 이 작업에 적용하거나 변경을 취소한 뒤 생성해 주세요.');
  }
  await runJobAction(jobId, async () => {
    if (current?.id === jobId) await flushSave();
    await nativeCall('resume', { jobId, ...(translationModel ? { translationModel } : {}) });
    await refresh();
    if (startingPrepared) { jobsPage = 0; renderJobs(); await show('jobs'); focusJob(jobId); }
  });
}
function nonnegative(value) { return Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0; }
function formatDuration(ms) {
  const seconds = Math.floor(nonnegative(ms) / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map((part) => String(part).padStart(2, '0')).join(':');
}
function formatSavedAt(value) {
  if (!value) return '아직 저장된 결과 없음';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '저장 시각 확인 불가' : new Intl.DateTimeFormat('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(date);
}
function stageLabel(stage) {
  return ({ extracting: '오디오 구간 추출 중', transcribing: '음성을 받아쓰는 중', translating: '자막을 번역하는 중', extract: '오디오 구간 추출 중', transcribe: '음성을 받아쓰는 중', translate: '자막을 번역하는 중' })[stage] || `진행 단계: ${stage}`;
}

async function loadCurrentJob(jobId) {
  const selection = ++selectionRevision;
  changingJob = true;
  $('resultJobSelector').disabled = true;
  renderResults();
  try {
    await flushSave();
    if (selection !== selectionRevision) return false;
    if (current?.id === jobId) return true;
    if (view === 'editor') await nativeCall('closeInlinePreview');
    if (selection !== selectionRevision) return false;
    const loaded = await nativeCall('loadJob', { jobId });
    if (selection !== selectionRevision) return false;
    // Edits entered while another job loaded must also reach storage before switching.
    await flushSave();
    if (selection !== selectionRevision) return false;
    if (!loaded?.job) throw new Error('작업을 불러오지 못했습니다. 목록을 새로고침해 주세요.');
    if (timeUi && !timeUi.owns(loaded.job)) return false;
    setLoadedJob(loaded);
    return true;
  } finally {
    if (selection === selectionRevision) { changingJob = false; $('resultJobSelector').disabled = false; renderResults(); }
  }
}
async function openJob(jobId, destination = 'editor') {
  const navigation = ++navigationRevision;
  const loaded = await loadCurrentJob(jobId);
  if (loaded && navigation === navigationRevision) await show(destination);
}
async function ensureResult() {
  if (current && !isPrepared(current)) return;
  const candidates = jobs.filter((job) => !isPrepared(job));
  const job = candidates.find((candidate) => candidate.status === 'completed') || candidates.find((candidate) => candidate.completedChunks > 0) || candidates[0];
  if (job) await loadCurrentJob(job.id);
}
function renderResultQuickList(candidates) {
  const list = $('resultQuickList');
  const browse = $('resultBrowse');
  const items = candidates.slice(0, 3);
  const selected = candidates.find(job => job.id === current?.id);
  if (selected && !items.some(job => job.id === selected.id)) items[items.length - 1] = selected;
  list.hidden = candidates.length < 2;
  browse.hidden = list.hidden;
  if (browse.hidden) browse.open = false;
  $('resultBrowseSummary').textContent = '빠른 선택';
  $('resultBrowseHint').textContent = candidates.length > items.length
    ? `전체 ${candidates.length}개 중 ${items.length}개 · 전체 목록은 작업 선택에서 확인하세요.`
    : `결과 ${candidates.length}개`;
  const key = JSON.stringify([items.map(job => [job.id, job.name, job.status, job.durationMs, Boolean(job.uri)]), current?.id, changingJob, refreshingResultId]);
  if (list.dataset.renderKey === key) return;
  const focusedId = list.contains(document.activeElement) ? document.activeElement.dataset.resultId : null;
  list.dataset.renderKey = key;
  const rows = items.map(job => {
    const node = el('button', undefined, 'result-quick-row');
    node.type = 'button';
    node.dataset.resultId = job.id;
    node.setAttribute('aria-pressed', String(job.id === current?.id));
    node.disabled = changingJob || refreshingResultId === current?.id;
    const text = el('span', undefined, 'result-quick-text');
    text.append(el('strong', job.name), el('span', (statusNames[job.status] || job.status) + ' · ' + formatDuration(job.durationMs)));
    node.append(jobVisualMark(job), text);
    node.addEventListener('click', () => {
      $('resultJobSelector').value = job.id;
      $('resultJobSelector').dispatchEvent(new Event('change', { bubbles: true }));
    });
    return node;
  });
  list.replaceChildren(...rows);
  if (focusedId && !browse.hidden) {
    const target = rows.find(node => node.dataset.resultId === focusedId && !node.disabled) || $('resultBrowseSummary');
    target.focus({ preventScroll: true });
  }
}

function renderResults() {
  syncTranslationAttribution();
  const candidates = jobs.filter((job) => !isPrepared(job));
  renderResultQuickList(candidates);
  updateSelector($('resultJobSelector'), candidates, current?.id);
  $('resultJobLabel').hidden = candidates.length < 2;
  $('resultEmpty').hidden = Boolean(current);
  $('resultContent').hidden = !current;
  const exportStatus = $('resultExportStatus');
  if (exportStatus.dataset.jobId !== (current?.id || '')) {
    exportStatus.dataset.jobId = current?.id || '';
    exportStatus.textContent = '';
    exportStatus.hidden = true;
    exportStatus.dataset.format = '';
    exportStatus.dataset.state = 'idle';
    exportStatus.classList.remove('error-text');
    $('resultCueDetails').open = false;
  }
  if (timeUi) timeUi.result(current, history.present, changingJob || refreshingResultId === current?.id);
  if (!current) {
    $('resultCueDetails').hidden = true;
    $('resultCuePreview').replaceChildren();
    delete $('resultCuePreview').dataset.renderKey;
    return;
  }
  const loading = changingJob || refreshingResultId === current.id;
  $('resultName').textContent = current.name;
  $('resultStateBadge').textContent = statusNames[current.status] || current.status;
  $('resultStateBadge').dataset.state = current.status;
  $('resultMeta').textContent = `자막 ${history.present.length}개 · ${formatDuration(current.durationMs)}`;
  $('resultStatus').textContent = loading ? '자막을 불러오는 중입니다…' : !history.present.length ? '아직 저장된 자막이 없습니다. 작업 화면에서 진행 상태를 확인해 주세요.' : !editable() ? '현재까지 저장된 부분 결과입니다. 생성이 완료되면 편집할 수 있습니다.' : '';
  $('resultStatus').hidden = !$('resultStatus').textContent;
  const mediaStatus = $('resultMediaStatus');
  mediaStatus.dataset.state = loading ? 'checking' : current.uri ? 'linked' : 'missing';
  mediaStatus.textContent = loading ? '원본 영상 연결 상태를 확인하고 있습니다.' : current.uri
    ? '영상 미리보기는 Android 플레이어에서 열립니다.'
    : '연결된 원본 영상이 없어 미리보기를 사용할 수 없습니다. 자막 확인과 저장은 가능합니다.';
  $('resultPreview').disabled = !current.uri || loading;
  $('editResult').querySelector('[data-result-edit-label]').textContent = editable() ? '자막 편집' : '자막 보기';
  $('editResult').disabled = !history.present.length || loading;
  $('editResult').classList.toggle('primary', Boolean(history.present.length) && !loading);

  const preview = $('resultCuePreview');
  const sample = history.present.slice(0, 3);
  $('resultCueDetails').hidden = loading || !sample.length;
  $('resultCueDetails').querySelector('summary').textContent = `자막 일부 보기 (${sample.length} / ${history.present.length}개)`;
  const previewKey = JSON.stringify([current.id, sample.map((cue) => [cue.start, cue.end, cue.original, cue.translated, cue.speaker, cue.speakerScope])]);
  if (preview.dataset.renderKey !== previewKey) {
    const rows = sample.map((cue, index) => {
      const row = el('div', undefined, 'result-cue-row');
      row.append(
        el('span', `${cueClock(cue.start)} – ${cueClock(cue.end)}`, 'es2-timecode result-cue-time'),
        el('p', speakerMarkedText(cue, history.present[index - 1]) || '내용이 없는 자막', 'result-cue-text')
      );
      return row;
    });
    preview.replaceChildren(...rows);
    preview.dataset.renderKey = previewKey;
  }
  syncEditorButtons();
}
function setLoadedJob({ job, cues }) {
  if (current?.id && current.id !== job.id && view === 'editor') {
    void nativeCall('closeInlinePreview').catch(() => {});
  }
  clearTimeout(saveTimer);
  current = job; history = createEditHistory(sortSubtitles(cues || []), 30);
  revision = 0; savedRevision = 0; page = 0; selectedIndex = 0;
  $('cueSearch').value = '';
  $('cueFilter').value = 'all';
  $('cueJump').value = '';
  $('jumpHint').textContent = '시:분:초 또는 #자막번호를 입력하세요.';
  $('editorName').textContent = current.name;
  $('saveStatus').textContent = '저장된 자막';
  $('saveStatus').classList.remove('error-text');
  $('retrySave').hidden = true;
  const interrupted = interruptedEdits.get(job.id);
  if (interrupted && interrupted.owner === job.settings?.accountId) {
    history = interrupted.history;
    page = interrupted.page;
    selectedIndex = interrupted.selectedIndex;
    revision = 1;
    interruptedEdits.delete(job.id);
    $('saveStatus').textContent = '이전 편집 내용을 복구했습니다. 저장해 주세요.';
    $('retrySave').hidden = false;
  }
  renderCues();
  renderResults();
}

function changed(cues, render = true) {
  if (!editable()) return;
  history = commitEdit(history, cues);
  revision += 1;
  scheduleSave();
  if (render) renderCues(); else { syncEditorButtons(); updateEditorCueContext(); }
}
function scheduleSave() {
  clearTimeout(saveTimer);
  $('saveStatus').textContent = '변경 내용을 저장합니다…';
  $('saveStatus').classList.remove('error-text');
  updateFeedbackSpace();
  saveTimer = setTimeout(() => { void flushSave().catch(() => {}); }, 650);
}
async function flushSave() {
  clearTimeout(saveTimer);
  if (saveFlight) await saveFlight;
  if (!dirty() || !current) return;
  const jobId = current.id;
  const savingRevision = revision;
  const cues = history.present.map((cue) => ({ ...cue }));
  $('saveStatus').textContent = '기기에 저장 중…';
  const request = nativeCall('saveCues', { jobId, cues });
  saveFlight = request;
  try {
    await request;
    const savedJob = jobs.find(job => job.id === jobId);
    if (savedJob && savedJob.cueCount !== cues.length) {
      savedJob.cueCount = cues.length;
      renderJobs();
    }
    if (current?.id === jobId) { savedRevision = savingRevision; $('saveStatus').textContent = '기기에 저장됨'; $('retrySave').hidden = true; $('saveStatus').classList.remove('error-text'); }
    if (timeUi) void refresh();
  } catch (error) {
    $('saveStatus').textContent = `저장 실패 · 입력은 유지됩니다. 다시 저장한 뒤 이동·재생해 주세요. ${error.message}`;
    $('saveStatus').classList.add('error-text'); $('retrySave').hidden = false;
    throw error;
  } finally { if (saveFlight === request) saveFlight = null; updateFeedbackSpace(); }
  if (dirty()) await flushSave();
}

function filteredIndices() {
  const query = $('cueSearch').value.trim().toLocaleLowerCase();
  const filter = $('cueFilter').value;
  return history.present.flatMap((cue, index) => {
    const matchesText = !query || `${cue.original || ''} ${cue.translated || ''}`
      .replace(/\r\n?|\n/g, ' ').toLocaleLowerCase().includes(query);
    const issue = issueReasons(cue, index).length > 0;
    const matchesFilter = filter === 'all' || (filter === 'untranslated' ? !(cue.translated || '').trim() : issue);
    return matchesText && matchesFilter ? [index] : [];
  });
}
function issueReasons(cue, index) {
  const reasons = [];
  if (cue.translationError) reasons.push(`번역 오류: ${cue.translationError}`);
  if (cue.timingAccuracy === 'estimated') reasons.push('자막 시간 추정 · 실제 영상과 싱크를 확인해 주세요.');
  if (!(cue.original || '').trim()) reasons.push('빈 원문 · 원문을 확인해 주세요.');
  if (!Number.isFinite(Number(cue.start)) || !Number.isFinite(Number(cue.end)) || cue.start < 0 || !(cue.end > cue.start)) reasons.push('잘못된 시간 · 종료는 시작보다 늦어야 합니다.');
  if (index > 0 && cue.start < history.present[index - 1].end) reasons.push('시간 겹침 · 이전 자막이 끝나기 전에 시작합니다.');
  return reasons;
}
function cueClock(value) { return Number.isFinite(Number(value)) && Number(value) >= 0 ? formatTimestamp(Number(value), '.') : '시간 확인 필요'; }
function updateFeedbackSpace() {
  const feedback = $('editorFeedback');
  const height = Math.ceil(feedback.getBoundingClientRect().height);
  const navHeight = Math.ceil(document.querySelector('.app-nav').getBoundingClientRect().height);
  if (height) document.body.style.setProperty('--editor-status-height', `${height}px`);
  document.body.style.removeProperty('--editor-feedback-height');
  if (navHeight) document.documentElement.style.setProperty('--app-nav-height', `${navHeight}px`);
  const sticky = document.body.classList.contains('is-editor') && height > 0 && getComputedStyle(feedback).position === 'sticky';
  document.documentElement.style.setProperty('--editor-top-clearance', `${sticky ? height + 12 : 12}px`);
}

function keepFocusedEditorControlVisible() {
  requestAnimationFrame(() => {
    const active = document.activeElement;
    if (!active?.matches('#editorView input, #editorView textarea, #editorView select')) return;
    const bounds = active.getBoundingClientRect();
    const navTop = document.querySelector('.app-nav').getBoundingClientRect().top;
    const feedback = $('editorFeedback');
    const feedbackBounds = feedback.getBoundingClientRect();
    const top = getComputedStyle(feedback).position === 'sticky' && feedbackBounds.top <= 1
      ? feedbackBounds.bottom + 8 : 8;
    if (bounds.top < top || bounds.bottom > navTop - 8) {
      active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  });
}
function updateEditorCueContext() {
  const cue = history.present[selectedIndex];
  const filtered = filteredIndices();
  const position = filtered.indexOf(selectedIndex);
  const context = $('editorCueContext');
  context.hidden = !cue;
  if (!cue) {
    $('prevCue').disabled = true;
    $('nextCue').disabled = true;
    $('previewSelectedCue').disabled = true;
    return;
  }
  const setText = (id, value) => {
    if ($(id).textContent !== value) $(id).textContent = value;
  };
  setText('editorCuePosition', `자막 ${selectedIndex + 1} / ${history.present.length}개`);
  setText('editorCueTiming', `${cueClock(cue.start)} → ${cueClock(cue.end)}${cue.speaker ? ` · 화자 ${cue.speaker}` : ''}`);
  setText('editorCueText', speakerMarkedText(cue, history.present[selectedIndex - 1]) || '내용이 없는 자막');
  const original = (cue.original || '').trim();
  const translated = (cue.translated || '').trim();
  const showOriginal = Boolean(original && translated && original !== translated);
  $('editorCueOriginal').hidden = !showOriginal;
  if (showOriginal) setText('editorCueOriginal', `원문: ${original}`);
  setText('editorVideoNote', current?.uri
    ? '여기부터 재생은 전체 화면으로 열립니다. 영상 함께 보기는 저장된 자막과 편집 화면을 같이 표시합니다.'
    : '연결된 영상이 없어 미리보기를 사용할 수 없습니다. 자막 편집과 저장은 계속 가능합니다.');
  $('prevCue').disabled = position <= 0;
  $('nextCue').disabled = position < 0 || position >= filtered.length - 1;
  if (!busyNodes.has($('previewSelectedCue'))) $('previewSelectedCue').disabled = !current?.uri;
}

function moveSelectedCue(delta) {
  const filtered = filteredIndices();
  const from = filtered.indexOf(selectedIndex);
  const target = from + delta;
  if (from < 0 || target < 0 || target >= filtered.length) return;
  selectedIndex = filtered[target];
  page = Math.floor(target / PAGE_SIZE);
  renderCues();
  focusCue(selectedIndex);
}

function focusCue(index) {
  const row = $('cueList').querySelector(`[data-index="${index}"]`);
  row?.focus({ preventScroll: true }); row?.scrollIntoView({ block: 'start' });
}
async function changePage(delta) {
  await flushSave();
  page += delta; selectedIndex = -1; renderCues(); focusCue(selectedIndex);
}
async function previewAt(positionMs) {
  await flushSave();
  await nativeCall('preview', { jobId: current.id, positionMs });
}
async function openInlinePreview() {
  if (view !== 'editor' || !current?.uri || !editable() || changingJob) return;
  const jobId = current.id;
  const selection = selectionRevision;
  const navigation = navigationRevision;
  const positionMs = Math.max(0, Math.round(Number(history.present[selectedIndex]?.start || 0) * 1000));
  await flushSave();
  if (view !== 'editor' || current?.id !== jobId || changingJob || selection !== selectionRevision || navigation !== navigationRevision) return;
  await nativeCall('openInlinePreview', { jobId, positionMs });
}
function syncEditorButtons() {
  if (!busyNodes.has($('inlinePreview'))) $('inlinePreview').disabled = !current?.uri || !editable() || changingJob;
  $('undo').disabled = !editable() || !history.past.length;
  $('redo').disabled = !editable() || !history.future.length;
  $('readOnlyNote').hidden = !current || editable();
  $('preview').disabled = !current?.uri;
  $('exportNote').textContent = editable() ? '번역이 없는 자막은 원문으로 내보냅니다.' : '현재까지 저장된 부분 자막을 내보냅니다. 번역이 없으면 원문을 사용합니다.';
  document.querySelectorAll('[data-export]').forEach((node) => { node.disabled = resultExportInFlight || changingJob || refreshingResultId === current?.id || !history.present.length; });
  document.querySelectorAll('#cueList input, #cueList textarea, #cueList [data-edit]').forEach((node) => {
    node.disabled = !editable() ||
      (node.dataset.splitIndex != null && !canSplitSubtitle(history.present[Number(node.dataset.splitIndex)]));
  });
  document.querySelectorAll('[data-last]').forEach((node) => { node.disabled = true; });
  const pages = Math.max(1, Math.ceil(filteredIndices().length / PAGE_SIZE));
  $('prevPage').disabled = page === 0;
  $('nextPage').disabled = page >= pages - 1;
}
function editorTimeValue(value) {
  if (value == null || value === '') return '';
  const seconds = Number(value);
  return Number.isFinite(seconds) ? String(Number(seconds.toFixed(3))) : '';
}
function field(labelText, tag, value, update, type) {
  const label = el('label', labelText);
  const input = el(tag); input.value = value ?? ''; input.disabled = !editable();
  if (type) { input.type = type; input.min = '0'; input.step = '0.001'; input.inputMode = 'decimal'; }
  input.addEventListener(type ? 'change' : 'input', () => update(input));
  label.append(input); return label;
}
function renderCues() {
  const indices = filteredIndices();
  const pages = Math.max(1, Math.ceil(indices.length / PAGE_SIZE));
  page = Math.min(page, pages - 1);
  $('cueCount').textContent = `${history.present.length}개`;
  const pageIndices = indices.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  if (!pageIndices.includes(selectedIndex)) selectedIndex = pageIndices[0] ?? -1;
  $('pageInfo').textContent = `${page + 1} / ${pages} · ${indices.length ? `${page * PAGE_SIZE + 1}–${Math.min((page + 1) * PAGE_SIZE, indices.length)} / ${indices.length}개` : '0개'}`;
  $('prevPage').disabled = page === 0;
  $('nextPage').disabled = page >= pages - 1;
  const fragment = document.createDocumentFragment();
  if (!indices.length) fragment.append(el('p', history.present.length ? '검색·필터 조건에 맞는 자막이 없습니다.' : '아직 저장된 자막이 없습니다.', 'empty'));
  for (const index of pageIndices) {
    const cue = history.present[index];
    const row = el('article', undefined, 'cue'); row.dataset.index = index; row.tabIndex = -1;
    const summary = button('', () => { selectedIndex = index; renderCues(); focusCue(index); });
    summary.className = 'cue-summary'; summary.setAttribute('aria-expanded', String(selectedIndex === index)); summary.setAttribute('aria-controls', `cue-detail-${index}`);
    const meta = el('span', undefined, 'cue-meta'); meta.append(el('strong', `자막 ${index + 1}${cue.speaker ? ` · 화자 ${cue.speaker}` : ''}`), el('span', `${cueClock(cue.start)} → ${cueClock(cue.end)}`, 'cue-clock'));
    const snippet = el('span', speakerMarkedText(cue, history.present[index - 1]) || '내용이 없는 자막', 'cue-snippet');
    summary.append(meta, snippet); row.append(summary);
    const reasons = issueReasons(cue, index);
    const issues = el('p', reasons.join(' · '), 'cue-issues hint'); issues.hidden = !reasons.length; row.append(issues);
    if (selectedIndex !== index) { fragment.append(row); continue; }
    row.classList.add('selected');
    const detail = el('div', undefined, 'cue-detail'); detail.id = `cue-detail-${index}`;
    const times = el('div', undefined, 'cue-times');
    for (const [key, label] of [['start', '시작 (초)'], ['end', '종료 (초)']]) {
      times.append(field(label, 'input', editorTimeValue(cue[key]), (input) => {
        if (!input.value || !Number.isFinite(Number(input.value))) { input.value = history.present[index][key]; return; }
        const next = updateSubtitleTimingAt(history.present, index, { [key]: Number(input.value) });
        const edited = next[index]; const sorted = sortSubtitles(next); selectedIndex = sorted.indexOf(edited);
        changed(sorted, false);
        const filtered = filteredIndices();
        page = Math.floor(Math.max(0, filtered.indexOf(selectedIndex)) / PAGE_SIZE);
        renderCues(); focusCue(selectedIndex);
      }, 'number'));
    }
    detail.append(times);
    for (const [key, label] of [['original', '원문'], ['translated', '번역']]) {
      detail.append(field(label, 'textarea', cue[key], (input) => {
        // Keep the focused DOM node and its exact draft, including trailing spaces and IME input.
        const next = updateSubtitleTextAt(history.present, index, key, input.value);
        next[index] = { ...next[index], [key]: input.value };
        changed(next, false);
        snippet.textContent = speakerMarkedText(next[index], history.present[index - 1]) || '내용이 없는 자막';
        const reasons = issueReasons(next[index], index); issues.textContent = reasons.join(' · '); issues.hidden = !reasons.length;
      }));
    }
    detail.append(field('화자 식별 (빈칸이면 미지정)', 'input', cue.speaker || '', (input) => {
      changed(updateSpeakerAt(history.present, index, input.value), false);
      meta.querySelector('strong').textContent = `자막 ${index + 1}${input.value.trim() ? ` · 화자 ${input.value.trim()}` : ''}`;
      snippet.textContent = speakerMarkedText(history.present[index], history.present[index - 1]);
    }));
    const actions = el('div', undefined, 'cue-actions');
    actions.append(button('여기부터 재생', () => previewAt(Math.round(history.present[index].start * 1000)), !current.uri));
    detail.append(actions);
    const details = el('details'); details.append(el('summary', '자막 분할 · 병합'));
    const editing = el('div', undefined, 'cue-actions');
    const split = button('중간에서 분할', () => changed(splitSubtitleAt(history.present, index)), !editable() || !canSplitSubtitle(cue)); split.dataset.edit = ''; split.dataset.splitIndex = String(index);
    const nextCue = history.present[index + 1];
    const differentSpeaker = Boolean(nextCue && ((cue.speaker || '') !== (nextCue.speaker || '') || (cue.speakerScope ?? null) !== (nextCue.speakerScope ?? null)));
    const merge = button('다음 자막과 병합', () => changed(mergeSubtitleWithNext(history.present, index)), !editable() || index === history.present.length - 1 || differentSpeaker); merge.dataset.edit = '';
    if (index === history.present.length - 1) merge.dataset.last = '';
    editing.append(split, merge); details.append(editing); detail.append(details); row.append(detail);
    fragment.append(row);
  }
  // Place the active editor before collapsed sibling cues; keep logical cue indices unchanged.
  const activeCue = fragment.querySelector('.cue.selected');
  if (activeCue) fragment.prepend(activeCue);
  $('cueList').replaceChildren(fragment);
  syncEditorButtons();
  updateEditorCueContext();
  document.querySelectorAll('[data-last]').forEach((node) => { node.disabled = true; });
  updateFeedbackSpace();
}

function readSettings() {
  return { sourceLanguage: $('sourceLanguage').value, sttModel: $('sttModel').value, targetLanguage: $('targetLanguage').value, translate: $('translate').checked, translationModel: $('translationModel').value.trim() || DEFAULT_TRANSLATION_MODEL };
}
function sameSettings(a, b) { return ['sourceLanguage', 'sttModel', 'targetLanguage', 'translate', 'translationModel'].every((key) => a[key] === b[key]); }
function settingsChanged() {
  settingsTouched = true; connectionError = '';
  const unsaved = !sameSettings(readSettings(), savedSettings);
  $('settingsStatus').textContent = unsaved ? '아직 저장하지 않은 변경이 있습니다. 새 영상에는 저장된 설정이 적용됩니다.' : '저장된 설정과 같습니다. 새 영상에 이 설정이 적용됩니다.';
  $('discardSettings').disabled = !unsaved;
  syncConnection();
}
function translationState() { $('targetLanguage').disabled = !$('translate').checked; $('translationModel').disabled = !$('translate').checked; syncConnection(); }
async function changeConnection(action) {
  if (changingConnection) return;
  changingConnection = true; syncConnection();
  try { await action(); }
  finally { changingConnection = false; syncConnection(); }
}
function relayDraftOrigin(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash ? url.origin : '';
  } catch { return ''; }
}
function relayTransmissionNotice(url, live = false) {
  return `${live ? '마이크 음성' : '실제 오디오와 자막 텍스트'}을 테스트 서버 ${url || '(주소 미설정)'} → OpenAI로 전송합니다. 개인 API 계정에는 요금이 청구되지 않으며 서버의 공유 사용량 한도로 중단될 수 있습니다.`;
}
function jobDestination(job) {
  const settings = job?.settings || {};
  return { mode: settings._cloudMode === 'relay' ? 'relay' : 'personal', origin: settings._relayOrigin || '' };
}
function matchesJobDestination(job) {
  if (job?.requiresCloud === false) return true;
  const destination = jobDestination(job);
  return destination.mode === connection.cloudMode && (destination.mode !== 'relay' || destination.origin === connection.reviewRelay.url);
}
function jobTransmissionNotice(job) {
  const destination = jobDestination(job);
  if (job.requiresCloud === false && job.settings?.translationEngine === 'local') {
    return '남은 번역은 기기에서 처리합니다.';
  }
  if (job.settings?.transcriptionEngine === 'local' && job.settings?.translationEngine === 'local') {
    return '기기에서 번역합니다.';
  }
  const data = job.settings?.transcriptionEngine === 'local' ? '번역용 자막'
    : job.settings?.translate === false || job.settings?.translationEngine === 'local' ? '추출 오디오' : '추출 오디오·번역용 자막';
  const retry = '분할·재요청으로 사용량이 늘 수 있습니다.';
  if (destination.mode === 'relay') {
    return `테스트 서버 ${destination.origin || '(주소 미설정)'} → OpenAI로 ${data} 전송. 개인 API 계정에는 요금이 청구되지 않으며 서버 공유 한도가 적용됩니다. ${retry}`;
  }
  return `개인 API · ${data} OpenAI 전송. API 사용 요금은 본인 계정에 청구됩니다(앱·ChatGPT 구독 별도). ${retry}`;
}
function jobWorkloadDetail(job) {
  if (job.settings?.transcriptionEngine === 'local') {
    return job.settings.translationEngine === 'local' ? '기기에 저장된 원문 자막을 번역합니다.'
      : '기기에 저장된 원문 자막만 번역하며, 미완료 번역부터 이어합니다.';
  }
  const workload = describeApiWorkload({
    durationSeconds: Number(job.durationMs) / 1000,
    chunkCount: Number(job.totalChunks),
    translationEnabled: job.settings?.translate !== false,
  });
  const scope = isPrepared(job) ? '예상 처리량' : '전체 작업 기준 · 저장된 체크포인트를 활용해 이어하기';
  return `${scope}: ${workload}. 실제 청구액·잔액·토큰 사용량은 앱에서 확인하지 않습니다. 요청을 다시 전송하면 추가 비용이 발생할 수 있습니다.`;
}
function jobDestinationWarning(job) {
  const destination = jobDestination(job);
  return `${destination.mode === 'relay' ? `테스트 서버 ${destination.origin}` : '개인 API'}로 준비한 작업입니다. API 설정에서 원래 연결로 전환해야 시작하거나 이어할 수 있습니다.`;
}
function syncFileGeneration({ relay, matches, locked, draftMode }) {
  const { mode, model } = fileGeneration;
  const local = mode === 'local';
  const personal = mode === 'personal';
  const personalReady = personal && !relay && connection.hasPersonalKey;

  const personalState = !connection.hasPersonalKey ? 'API 연결 필요'
    : relay ? '개인 API 연결로 전환 필요'
    : connectionError ? '연결 확인 실패 · 설정 확인'
    : matches ? '연결 확인됨' : '키 저장됨 · 연결 미확인';
  const localState = model?.installed ? model.label + ' 모델 설치됨'
    : model ? model.label + ' 모델 설치 필요' : '영상에서 말하는 언어의 모델 선택 필요';
  const modelReadiness = model?.installed ? localState + ' · 개인 API 불필요' : '모델 설치 필요 · 개인 API 불필요';
  if ($('localModelReadiness').textContent !== modelReadiness) $('localModelReadiness').textContent = modelReadiness;
  const status = local ? localState : personal ? personalState : '새 작업 화면에서 선택할 수 있습니다.';
  const modeLabel = local ? '로컬 AI' : personal ? '개인 OpenAI API' : '미선택';

  $('fileGenerationChoices').disabled = !settingsHydrated || busyNodes.has($('fileGenerationChoices'));
  $('fileGenerationLocal').checked = local;
  $('fileGenerationPersonal').checked = personal;
  $('fileGenerationSummary').textContent = modeLabel;
  const setupStatus = settingsHydrated ? status : '설정을 확인하고 있습니다.';
  if ($('fileGenerationStatus').textContent !== setupStatus) $('fileGenerationStatus').textContent = setupStatus;
  const needsPersonalSettings = personal && !personalReady;
  $('fileGenerationActions').hidden = !local && !needsPersonalSettings;
  $('fileGenerationModel').hidden = !local;
  $('fileGenerationModel').firstElementChild.textContent = model?.installed ? '모델 관리' : '모델 다운로드';
  $('fileGenerationApi').hidden = !needsPersonalSettings;
  $('fileGenerationUsePersonal').hidden = !relay || draftMode !== 'personal' || !connection.hasPersonalKey;
  if (!busyNodes.has($('fileGenerationUsePersonal'))) $('fileGenerationUsePersonal').disabled = locked;
  if (!busyNodes.has($('pickRelayVideo'))) $('pickRelayVideo').disabled = !relay || !connection.reviewRelay.hasCode || changingConnection;
  syncFileDraft();
}
function syncConnection() {
  if (timeUi) { syncFileDraft(); return; }
  const selected = readSettings();
  const checked = connection.keyCheck;
  const relay = connection.cloudMode === 'relay';
  const modeLabel = relay ? '테스트 서버' : '개인 API';
  const matches = checked && !connectionError && (checked.cloudMode || 'personal') === connection.cloudMode && (!relay || checked.relayOrigin === connection.reviewRelay.url) && checked.transcriptionModel === selected.sttModel && (!selected.translate || checked.translationModel === selected.translationModel);
  const running = jobs.some((job) => ['running', 'queued'].includes(job.status));
  const locked = running || changingConnection || checkingConnection;
  const draftMode = connectionModeDraft || connection.cloudMode;
  $('cloudMode').value = draftMode;
  $('personalApiSettings').hidden = draftMode !== 'personal';
  $('reviewRelaySettings').hidden = draftMode !== 'relay';
  $('connectionModeStatus').textContent = `현재 연결: ${modeLabel}${relay ? ` · ${connection.reviewRelay.url || '주소 미설정'}` : ''}.${connectionModeDraft === 'relay' && !relay ? ' 테스트 서버 연결 저장을 눌러야 전환됩니다.' : ''}${running ? ' 실행 또는 대기 중인 작업을 일시정지해야 연결을 변경할 수 있습니다.' : ''}`;
  $('reviewRelayStatus').textContent = connection.reviewRelay.hasCode ? '테스트 코드가 암호화되어 저장되어 있습니다. 같은 서버 주소에서만 빈 코드로 저장된 코드를 재사용할 수 있습니다. 다른 서버는 새 코드를 입력하세요.' : '전용 테스트 접근 코드를 입력하세요. 기기에서 암호화해 보관하며 다시 표시하지 않습니다.';
  $('keyStatus').textContent = connection.hasPersonalKey ? `API 키가 암호화되어 저장되어 있습니다.${running ? ' 키를 바꾸거나 삭제하려면 작업을 일시정지해 주세요.' : ''}` : '저장된 API 키가 없습니다. 본인의 키를 입력해 주세요.';
  $('cloudLiveEntryStatus').textContent = connection.hasKey
    ? '연결 저장됨 · 전송·요금은 시작 전에 확인'
    : '개인 API 또는 테스트 서버 연결 필요';
  $('settingsModel').textContent = `음성 인식: ${selected.sttModel} · ${selected.translate ? `번역: ${selected.translationModel}` : '번역 안 함'}`;
  // The header state must describe the current saved connection, not the unsaved draft.
  $('apiSettingsSummary').textContent = `${modeLabel} · ${checkingConnection ? '확인 중' : !connection.hasKey ? '연결 필요' : connectionError ? '확인 실패' : matches ? '연결 확인됨' : '연결 미확인'}`;
  $('defaultSettingsSummary').textContent = settingsSummary(savedSettings);
  const connectionHealth = checkingConnection ? 'checking' : !connection.hasKey ? 'missing' : connectionError ? 'error' : matches ? 'verified' : 'saved';
  const healthLabels = { checking: '확인 중', missing: '연결 필요', error: '확인 실패', verified: '연결 확인됨', saved: '연결 미확인' };
  $('settingsConnectionHealth').dataset.state = connectionHealth;
  $('settingsConnectionHealth').textContent = healthLabels[connectionHealth];
  const healthGuides = {
    checking: '인증 및 선택 모델 접근 확인 중입니다.',
    missing: '파일 자막 생성 전 개인 API 키 또는 테스트 서버 연결을 저장하세요.',
    error: '상세 설정에서 연결 확인 실패 원인을 확인하세요.',
    verified: '인증·모델 접근 확인 완료. 결제 상태와 잔액은 확인하지 않습니다.',
    saved: '연결 확인으로 인증과 선택 모델 접근을 검사하세요.',
  };
  $('settingsConnectionHelp').textContent = connectionModeDraft === 'relay' && !relay
    ? '테스트 서버 전환은 주소와 전용 코드를 입력하고 연결 저장을 눌러야 완료됩니다.'
    : running && connection.hasKey
      ? '실행·대기 중인 작업을 먼저 일시정지해야 연결 정보를 변경하거나 삭제할 수 있습니다.'
      : healthGuides[connectionHealth];
  $('settingsConnectionSummary').textContent = modeLabel;
  $('settingsDefaultsOverview').textContent = settingsSummary(savedSettings);
  const unsavedDefaultChanges = !sameSettings(selected, savedSettings);
  $('settingsDefaultsHelp').textContent = unsavedDefaultChanges
    ? '입력 변경은 아직 적용되지 않습니다. 저장 전에는 기존 기본값을 사용합니다.'
    : '새로 선택하는 영상에 적용됩니다. 기존 작업 설정은 유지됩니다.';
  $('cloudLiveNotice').textContent = relay ? relayTransmissionNotice(connection.reviewRelay.url, true) : '개인 API 연결: 마이크 음성을 OpenAI로 전송합니다. 본인의 API 키와 별도 이용 요금이 필요하며 인식 시작 전 안내를 제공합니다.';
  if (relay) $('cloudLiveNotice').closest('.source-help').open = true;
  if (!checkingConnection) $('connectionStatus').textContent = `${modeLabel} · ${connectionError || (matches ? `인증 · 모델 접근 확인 (${formatSavedAt(checked.checkedAt)}). 결제 상태나 잔액을 확인한 것은 아닙니다.` : '연결 확인은 현재 연결의 인증과 선택 모델 접근만 검사합니다. 결제 상태나 잔액은 확인하지 않습니다.')}`;
  $('connectionStatus').classList.toggle('error-text', Boolean(connectionError));
  syncFileGeneration({ relay, matches, locked, draftMode });
  for (const [node, disabled] of [[$('checkConnection'), !connection.hasKey || draftMode !== connection.cloudMode || checkingConnection || changingConnection], [$('requestClearKey'), !connection.hasPersonalKey || locked], [$('clearKey'), !connection.hasPersonalKey || locked], [$('apiKey'), locked], [$('keyForm').querySelector('[type="submit"]'), locked], [$('cloudMode'), running || checkingConnection || changingConnection], [$('reviewRelayUrl'), locked], [$('reviewRelayCode'), locked], [$('reviewRelayForm').querySelector('[type="submit"]'), locked], [$('requestClearReviewRelay'), !connection.reviewRelay.hasCode || locked], [$('clearReviewRelay'), !connection.reviewRelay.hasCode || locked]]) {
    if (!busyNodes.has(node)) node.disabled = disabled;
  }
}
function hydrateSettings(settings) {
  for (const key of ['sourceLanguage', 'sttModel', 'targetLanguage', 'translationModel']) {
    if (typeof settings[key] === 'string' && settings[key]) {
      if ($(key).tagName === 'SELECT' && !Array.from($(key).options).some((option) => option.value === settings[key])) {
        const option = el('option', settings[key]); option.value = settings[key]; $(key).append(option);
      }
      $(key).value = settings[key];
    }
  }
  $('translate').checked = settings.translate !== false;
  translationState();
}
translationState();
$('settingsForm').addEventListener('input', settingsChanged);
$('settingsForm').addEventListener('change', settingsChanged);
$('translate').addEventListener('change', translationState);
$('settingsForm').addEventListener('submit', (event) => {
  event.preventDefault();
  void run(event.submitter, async () => {
    $('settingsStatus').textContent = '설정 저장 중…';
    try {
      const settings = readSettings();
      await nativeCall('setSettings', { settings });
      savedSettings = { ...settings };
      connectionError = '';
      await refresh();
      const unsaved = !sameSettings(readSettings(), savedSettings);
      $('settingsStatus').textContent = unsaved ? '설정을 기기에 저장했습니다. 그 뒤 입력한 변경은 아직 저장하지 않았습니다.' : '다음 작업의 설정을 기기에 저장했습니다.';
      $('discardSettings').disabled = !unsaved;
    } catch (error) {
      $('settingsStatus').textContent = '설정을 저장하지 못했습니다. 다시 시도해 주세요.';
      throw error;
    }
  });
});
$('keyForm').addEventListener('submit', (event) => {
  event.preventDefault();
  void run(event.submitter, () => changeConnection(async () => { const key = $('apiKey').value.trim(); if (!key) throw new Error('API 키를 입력해 주세요.'); await nativeCall('setKey', { key }); $('apiKey').value = ''; $('reviewRelayCode').value = ''; connectionModeDraft = null; connectionError = ''; await refresh(); message('API 키를 암호화해 저장했습니다. 연결 확인으로 키와 모델 접근을 검사할 수 있습니다.'); }));
});
$('cloudMode').addEventListener('change', (event) => {
  $('reviewRelayCode').value = ''; $('apiKey').value = '';
  $('confirmClearReviewRelay').hidden = true; $('confirmClearKey').hidden = true;
  connectionModeDraft = $('cloudMode').value;
  syncConnection();
  if (connectionModeDraft === 'personal') void run(event.currentTarget, () => changeConnection(async () => {
    try { await nativeCall('usePersonalApi'); connectionModeDraft = null; connectionError = ''; await refresh(); }
    finally { connectionModeDraft = null; }
  }));
});
$('reviewRelayForm').addEventListener('input', () => { relayDraftTouched = true; });
$('apiSettings').addEventListener('toggle', () => { if (!$('apiSettings').open) { $('reviewRelayCode').value = ''; $('apiKey').value = ''; } });
$('reviewRelayForm').addEventListener('submit', (event) => {
  event.preventDefault();
  void run(event.submitter, () => changeConnection(async () => {
    const url = $('reviewRelayUrl').value.trim();
    const code = $('reviewRelayCode').value.trim();
    if (!code && (!connection.reviewRelay.hasCode || relayDraftOrigin(url) !== connection.reviewRelay.url)) throw new Error('다른 서버 주소에는 새 테스트 접근 코드를 입력해 주세요.');
    await nativeCall('setReviewRelay', { url, code });
    $('reviewRelayCode').value = ''; connectionModeDraft = null; relayDraftTouched = false; connectionError = '';
    await refresh(); message('테스트 서버 연결을 저장했습니다. 실제 오디오와 자막은 표시된 서버를 거쳐 OpenAI로 전송됩니다.');
  }));
});
$('jumpForm').addEventListener('submit', (event) => {
  event.preventDefault();
  const value = $('cueJump').value.trim();
  let index = -1;
  if (/^#\d+$/.test(value)) index = Number(value.slice(1)) - 1;
  else if (/^\d{1,3}:[0-5]\d:[0-5]\d(?:\.\d{1,3})?$/.test(value)) {
    const [hours, minutes, seconds] = value.split(':').map(Number);
    const at = hours * 3600 + minutes * 60 + seconds;
    index = history.present.findIndex((cue) => cue.end > at);
  } else {
    $('editorTools').open = true;
    $('jumpHint').textContent = '시간은 01:20:00, 자막 번호는 #245 형식으로 입력해 주세요.';
    return;
  }
  if (index < 0 || index >= history.present.length) { $('editorTools').open = true; $('jumpHint').textContent = '해당 위치에 저장된 자막이 없습니다. 시간이나 번호를 확인해 주세요.'; return; }
  $('cueSearch').value = ''; $('cueFilter').value = 'all'; page = Math.floor(index / PAGE_SIZE); selectedIndex = index; renderCues();
  focusCue(index);
  $('jumpHint').textContent = `자막 ${index + 1}로 이동했습니다. 검색과 필터를 전체로 변경했습니다.`;
});
async function saveFileGenerationMode(mode) {
  await nativeCall('setFileGenerationMode', { mode });
  fileGenerationRevision++;
  fileGeneration = { ...fileGeneration, mode };
  syncConnection();
  await refresh();
}
$('fileGenerationChoices').addEventListener('change', (event) => {
  const control = event.target;
  const mode = control.value;
  if (!['local', 'personal'].includes(mode)) return;
  const focused = document.activeElement === control;
  const navigation = navigationRevision;
  void run($('fileGenerationChoices'), () => saveFileGenerationMode(mode)).then(() => {
    if (focused && navigation === navigationRevision && view === 'settings' && document.activeElement === document.body) {
      control.focus({ preventScroll: true });
    }
  });
});
async function openPersonalFileSettings() {
  connectionModeDraft = connection.cloudMode === 'relay' ? 'personal' : null;
  syncConnection();
  await openSettings();
}

function showSubscriptionStatus(data) {
  const status = $('subtitleSubscriptionStatus');
  const options = $('subtitleSubscriptionPlans');
  const wasVerified = subscriptionVerified;
  subscriptionVerified = data?.entitlementVerified === true;
  status.dataset.state = subscriptionVerified ? 'verified' : data?.pending ? 'pending' : data?.purchaseEnabled ? 'available' : 'unavailable';
  options.replaceChildren();
  $('subtitleRestoreSubscription').hidden = data?.verificationConfigured !== true;
  $('subtitleManageSubscription').hidden = data?.verificationConfigured !== true;
  if (subscriptionVerified) status.textContent = '광고 제거 구독이 적용되었습니다.';
  else if (data?.pending) status.textContent = 'Google Play에서 결제가 처리 중입니다. 완료 후 구독을 다시 확인해 주세요.';
  else if (data?.purchaseEnabled) {
    status.textContent = '구독은 자동 갱신됩니다. Google Play에서 해지하거나 관리할 수 있습니다.';
    for (const plan of data.plans ?? []) {
      if (!['monthly', 'yearly'].includes(plan.basePlanId) || !plan.price) continue;
      const label = plan.basePlanId === 'monthly' ? '월간' : '연간';
      const option = button(`${label} 구독 · ${plan.price}`, async () => {
        if (!await nativeCall('buySubscription', { plan: plan.basePlanId })) {
          showSubscriptionStatus(await nativeCall('getSubscriptionOptions'));
          throw new Error('구매 화면을 열 수 없습니다. Google Play 연결과 현재 구독 상태를 확인해 주세요.');
        }
        options.replaceChildren();
        status.dataset.state = 'pending';
        status.textContent = 'Google Play에서 결제를 마친 뒤 구독 상태를 확인해 주세요.';
      });
      option.classList.add('subscription-plan');
      option.setAttribute('aria-label', `${label} 구독 · ${plan.price}`);
      option.replaceChildren(el('span', `${label} 구독`, 'subscription-plan-label'), el('strong', plan.price, 'subscription-plan-price'), el('span', '광고 제거 · 자동 갱신', 'subscription-plan-benefit'));
      options.append(option);
    }
  } else if (data?.hasPurchase || wasVerified) status.textContent = '현재 광고 제거 권한을 확인할 수 없습니다. Google Play 구독 상태를 확인한 뒤 구매 복원을 시도해 주세요.';
  else if (data?.available || data?.verificationAvailable === false && data.verificationConfigured) status.textContent = '지금은 구독 구매를 확인할 수 없습니다. 잠시 후 다시 시도해 주세요.';
  else status.textContent = '현재 구매 가능한 광고 제거 구독이 없습니다.';
}

function rememberDraftChoices() {
  if (!fileDraft) return;
  const draftId = fileDraft.id;
  void nativeCall('saveFileDraftChoices', { draftId, choices: draftOptions }).catch(error => {
    if (fileDraft?.id === draftId) message(error.message || '현재 영상의 선택을 저장하지 못했습니다.', true);
  });
}
function assignFileDraft(next, keepChoices = false) {
  if (!next?.id) {
    fileDraft = null;
    draftOptions = null;
    fileKeyFailed = false;
    return;
  }
  if (fileDraft?.id !== next.id) {
    const previous = next.choices || (keepChoices ? draftOptions : null);
    const mode = previous?.mode ?? fileGeneration.mode;
    const source = previous?.source ?? savedSettings.sourceLanguage;
    const target = previous?.target ?? savedSettings.targetLanguage;
    if (timeUi) {
      draftOptions = timeUi.draftOptions(previous);
    } else draftOptions = {
      mode: ['local', 'personal'].includes(mode) ? mode : '',
      translation: previous?.translation === 'personal' || (localTranslationTrial && previous?.translation === 'local') ? previous.translation : 'none',
      source: Object.prototype.hasOwnProperty.call(languageNames, source) ? source : 'auto',
      target: target !== 'auto' && Object.prototype.hasOwnProperty.call(languageNames, target) ? target : 'ko',
    };
    if (!keepChoices) fileKeyFailed = false;
  }
  fileDraft = next;
}
function draftSettings() {
  return {
    ...savedSettings,
    transcriptionEngine: draftOptions.mode,
    translationEngine: draftOptions.translation,
    translate: draftOptions.translation !== 'none',
    sourceLanguage: draftOptions.mode === 'local' ? fileGeneration.model?.language || 'auto' : draftOptions.source,
    targetLanguage: draftOptions.target,
  };
}
function syncTranslationAttribution() {
  const visible = current?.settings?.translationEngine === 'local' && history.present.some(cue => cue.translated);
  for (const slot of document.querySelectorAll('[data-translation-attribution]')) {
    slot.hidden = !visible;
    if (visible && !slot.firstChild) {
      const badge = el('img', undefined, 'translation-attribution');
      badge.src = 'google-translate-attribution.png';
      badge.alt = 'powered by Google Translate';
      slot.append(badge);
    }
  }
}
function validLocalPair(settings) {
  return localTranslationLanguages.includes(settings.sourceLanguage) &&
    localTranslationLanguages.includes(settings.targetLanguage) && settings.sourceLanguage !== settings.targetLanguage;
}
function translationModelState(settings) {
  const key = JSON.stringify([fileDraft.id, settings.sourceLanguage, settings.targetLanguage]);
  if (localModelCheck?.key === key) return localModelCheck;
  const check = { key, pending: true, ready: false };
  localModelCheck = check;
  void nativeCall('checkLocalTranslation', { settings }).then(
    ready => { check.ready = ready === true; },
    () => { check.ready = false; }
  ).finally(() => {
    check.pending = false;
    if (check === localModelCheck) syncFileDraft();
  });
  return check;
}
function renderRecentFiles() {
  const bySource = new Map();
  for (const job of jobs) {
    if (!job.uri || !job.name || bySource.has(job.uri)) continue;
    bySource.set(job.uri, job);
    if (bySource.size === 5) break;
  }
  const entries = [...bySource.values()];
  $('recentFiles').hidden = Boolean(fileDraft) || !entries.length;
  const fingerprint = JSON.stringify(entries.map(job => [job.id, job.name, job.durationMs]));
  if (fingerprint === recentFilesKey) return;
  recentFilesKey = fingerprint;
  $('recentFilesList').replaceChildren(...entries.map(job => button(
    `${job.name} · ${formatDuration(job.durationMs)}`,
    () => selectFileDraft('selectRecentFileDraft', { jobId: job.id })
  )));
}
function syncFileDraft() {
  renderRecentFiles();
  $('fileDraft').hidden = !fileDraft;
  const choose = $('pickVideo');
  choose.classList.toggle('primary', !fileDraft);
  $('pickVideoLabel').textContent = fileDraft?.needsReselect ? '같은 영상 다시 선택' : fileDraft ? '다른 영상 고르기' : '동영상 고르기';
  for (const id of ['pickVideo', 'pickSourceFile']) {
    if (!busyNodes.has($(id))) $(id).disabled = draftActionBusy;
  }
  if (!fileDraft) return;
  if (timeUi) {
    $('fileDraftHeading').textContent = fileDraft.name;
    $('fileDraftDuration').textContent = formatDuration(fileDraft.durationMs);
    timeUi.draft(fileDraft, draftOptions, draftActionBusy);
    return;
  }
  const { mode, translation, source, target } = draftOptions;
  const { model } = fileGeneration;
  const cloudSpeech = mode === 'personal';
  const cloudTranslation = translation === 'personal';
  const needsKey = cloudSpeech || cloudTranslation;
  const local = mode === 'local';
  const localTranslation = localTranslationTrial && translation === 'local';
  const pairValid = !localTranslation || validLocalPair(draftSettings());
  const exceeds = fileDraft.durationMs > (local ? 3600000 : 10800000);
  const localReady = !local || Boolean(model?.installed);
  const keyReady = !needsKey || (connection.hasPersonalKey && !fileKeyFailed);
  const canPrepare = mode && !fileDraft.needsReselect && !exceeds;
  const translationCheck = localTranslation && localReady && canPrepare && pairValid ? translationModelState(draftSettings()) : null;
  const translationReady = !localTranslation || translationCheck?.ready === true;
  const setupLabel = !canPrepare ? '' : !localReady ? '언어 모델 준비'
    : !pairValid ? '' : !keyReady ? (fileKeyFailed ? '키 다시 등록' : '키 등록 및 연결 확인')
    : translationCheck && !translationReady && !translationCheck.pending ? '번역 언어 모델 받기' : '';

  $('fileDraftHeading').textContent = fileDraft.name;
  $('fileDraftDuration').textContent = formatDuration(fileDraft.durationMs);
  $('draftLocal').checked = local;
  $('draftPersonal').checked = cloudSpeech;
  $('draftTranscription').disabled = draftActionBusy;
  $('draftLocalModels').hidden = !local || !localReady;
  $('draftLocalTranslation').hidden = !localTranslationTrial;
  $('draftLocalTranslation').disabled = !localTranslationTrial;
  $('draftTranslation').value = translation;
  $('draftTarget').value = target;
  $('draftSource').value = source;
  $('draftTargetRow').hidden = translation === 'none';
  $('draftAdvanced').hidden = !needsKey;
  $('draftSourceRow').hidden = !cloudSpeech || !localTranslation;
  for (const option of $('draftTarget').options) option.disabled = localTranslation && !localTranslationLanguages.includes(option.value);
  for (const option of $('draftSource').options) option.disabled = localTranslation && option.value !== 'auto' && !localTranslationLanguages.includes(option.value);
  for (const id of ['draftTranslation', 'draftTarget', 'draftSource']) $(id).disabled = draftActionBusy;

  $('draftTransfer').hidden = !needsKey;
  $('draftTransfer').textContent = needsKey
    ? `${cloudSpeech && cloudTranslation ? '추출한 오디오와 번역용 자막' : cloudSpeech ? '추출한 오디오' : '번역용 자막'}을 OpenAI로 보냅니다. API 요금은 별도입니다.`
    : '';
  const guidance = fileDraft.needsReselect ? '원본을 읽을 수 없습니다. 같은 영상을 다시 선택해 주세요.'
    : !mode ? '음성 인식 방식을 선택해 주세요.'
    : exceeds ? (local ? '기기에서 인식할 수 있는 영상은 최대 60분입니다.' : 'GPT API로 인식할 수 있는 영상은 최대 3시간입니다.')
    : !localReady ? '영상에서 말하는 언어의 모델을 준비해 주세요.'
    : !pairValid ? '기기 번역은 한국어, 영어, 일본어 중 서로 다른 두 언어를 선택해 주세요.'
    : !keyReady ? (fileKeyFailed ? '연결 확인에 실패했습니다. 키를 확인하거나 다시 등록해 주세요.' : 'OpenAI API 키를 등록해 주세요.')
    : translationCheck?.pending ? '기기 번역 모델을 확인하고 있습니다.'
    : localTranslation && !translationReady ? 'Wi‑Fi에서 번역 언어 모델을 받아 주세요.'
    : fileDraft.requiresCopy ? '시작할 때 영상 사본의 저장을 확인합니다.'
    : local ? `${model.label} 모델을 사용해 기기에서 음성을 인식합니다.` : '';
  if ($('draftReadiness').textContent !== guidance) $('draftReadiness').textContent = guidance;
  $('draftSetup').hidden = !setupLabel;
  $('draftSetup').textContent = setupLabel;
  $('draftSetup').disabled = draftActionBusy;
  $('draftKeyPage').hidden = !setupLabel || !localReady || keyReady;
  $('draftKeyCheck').hidden = !setupLabel || !localReady || keyReady || !fileKeyFailed || !connection.hasPersonalKey;
  $('draftKeyCheck').disabled = draftActionBusy;
  $('startFileDraft').hidden = Boolean(setupLabel);
  $('startFileDraft').textContent = localTranslation ? '자막 만들고 Google Translate로 번역' : '자막 만들기';
  $('startFileDraft').disabled = draftActionBusy || !canPrepare || !localReady || !keyReady || !pairValid || !translationReady;
}
async function withDraftAction(action) {
  if (draftActionBusy) return;
  draftActionBusy = true;
  syncFileDraft();
  try { return await action(); }
  finally { draftActionBusy = false; syncFileDraft(); }
}
async function selectFileDraft(method, params) {
  await withDraftAction(async () => {
    const onScreen = navigationRevision;
    const selected = await nativeCall(method, params);
    if (!selected?.fileDraft) return;
    draftRevision += 1;
    assignFileDraft(selected.fileDraft, Boolean(fileDraft));
    rememberDraftChoices();
    syncFileDraft();
    if (onScreen === navigationRevision && view === 'video') $('fileDraftHeading').focus();
  });
}
async function runDraftKeyCheck(method) {
  const id = fileDraft?.id;
  const navigation = navigationRevision;
  try {
    const checked = await nativeCall(method, { settings: draftSettings() });
    if (checked && fileDraft?.id === id) fileKeyFailed = false;
  } catch (error) {
    if (fileDraft?.id === id) fileKeyFailed = true;
    throw error;
  } finally {
    await refresh();
    if (fileDraft?.id === id && view === 'video' && navigation === navigationRevision) $('fileDraftHeading').focus();
  }
}
async function prepareDraftRequirement() {
  await withDraftAction(async () => {
    if (draftOptions.mode === 'local' && !fileGeneration.model?.installed) {
      await chooseDraftLocalModel();
    } else if ((draftOptions.mode === 'personal' || draftOptions.translation === 'personal') && (!connection.hasPersonalKey || fileKeyFailed)) {
      await runDraftKeyCheck('registerPersonalKey');
    } else if (draftOptions.translation === 'local' && localTranslationTrial && localModelCheck) {
      const checked = localModelCheck;
      checked.pending = true;
      syncFileDraft();
      try { checked.ready = await nativeCall('prepareLocalTranslation', { settings: draftSettings() }) === true; }
      finally { checked.pending = false; }
    }
  });
}
async function chooseDraftLocalModel() {
  await nativeCall('openLocalModelManager');
  await refresh();
  if (view === 'video' && fileDraft) $('fileDraftHeading').focus();
}
async function showPaidJob(jobId, navigation, notice, isError = false) {
  jobsPage = 0;
  jobsStatusFilter = 'all';
  jobsSearchQuery = $('jobsSearch').value = '';
  jobsSortMode = $('jobsSort').value = 'priority';
  await refresh();
  if (navigation !== navigationRevision) return;
  jobsPage = Math.max(0, Math.floor(filteredJobsForList().findIndex(job => job.id === jobId) / JOBS_PAGE_SIZE));
  renderJobs();
  await show('jobs');
  focusJob(jobId);
  message(notice, isError);
}

async function submitTranslation({ jobId, updatedAt, requestId, targetLanguage, minutes, accountId }) {
  if (current?.id !== jobId || !editable() || changingJob || refreshingResultId === jobId || dirty()) {
    throw new Error('선택한 자막이 바뀌었습니다. 저장 후 다시 확인해 주세요.');
  }
  const navigation = navigationRevision;
  const result = await nativeCall('timeTranslate', { jobId, updatedAt, requestId, targetLanguage, minutes, accountId });
  if (!result?.jobId) throw new Error('번역 작업을 확인할 수 없습니다. 작업 목록을 새로고침해 주세요.');
  await showPaidJob(result.jobId, navigation, '번역 작업을 시작했습니다. 원본 자막은 유지됩니다.');
}

async function submitFileDraft() {
  if (timeUi) {
    const id = fileDraft.id;
    return timeUi.start(fileDraft, draftOptions, ({ minutes, accountId, settings }) => withDraftAction(async () => {
      if (fileDraft?.id !== id || fileDraft.needsReselect) throw new Error('선택한 영상을 다시 확인해 주세요.');
      const navigation = navigationRevision;
      const result = await nativeCall('startFileDraft', { draftId: id, mode: 'paid', settings, minutes, accountId });
      if (!result?.job?.id) throw new Error('작업 시작을 확인하지 못했습니다. 작업 목록을 새로고침해 주세요.');
      if (fileDraft?.id === id) { draftRevision++; assignFileDraft(null); }
      const failed = result.started === false || ['paused', 'error'].includes(result.job.status);
      const notice = failed ? result.startError || '작업 상태를 확인하고 이어해 주세요.' : '자막 만들기를 시작했습니다.';
      await showPaidJob(result.job.id, navigation, notice, failed);
    }));
  }
  await withDraftAction(async () => {
    const startedId = fileDraft.id;
    const navigation = navigationRevision;
    const result = await nativeCall('startFileDraft', { draftId: startedId, mode: draftOptions.mode, settings: draftSettings() });
    if (!result?.local && !result?.job?.id) return;
    if (result.job?.id && fileDraft?.id === startedId) {
      draftRevision += 1;
      assignFileDraft(null);
    }
    if (result.job?.id && navigation === navigationRevision) {
      await refresh();
      if (navigation !== navigationRevision) return;
      await show('jobs');
      focusJob(result.job.id);
      if (result.started === false || ['paused', 'error'].includes(result.job.status)) {
        message(result.startError || '작업을 저장했습니다. 작업 화면에서 상태를 확인하고 이어해 주세요.', true);
      } else {
        message('자막 만들기를 시작했습니다.');
      }
    }
  });
}
function renderVideoFolder(result) {
  const folderName = result?.folderName || '';
  const items = result?.items ?? [];
  $('folderQueryRow').hidden = !folderName;
  $('pickVideoFolder').textContent = folderName ? '다른 폴더 고르기' : '폴더 고르기';
  $('folderStatus').textContent = !folderName ? '검색할 폴더를 고르세요.'
    : items.length ? `${folderName} · 영상 ${items.length}개 표시${result.hasMore ? ' · 파일명으로 검색 범위를 좁혀 주세요.' : ''}`
    : `${folderName} · 검색된 영상이 없습니다.`;
  $('folderVideos').replaceChildren(...items.map(item => button(
    item.name, () => selectFileDraft('selectFolderFileDraft', { id: item.id })
  )));
}
async function searchVideoFolder() {
  const revision = ++folderSearchRevision;
  try {
    const result = await nativeCall('searchVideoFolder', { query: $('folderQuery').value.trim() });
    if (revision === folderSearchRevision) renderVideoFolder(result);
  } catch (error) {
    if (revision === folderSearchRevision) $('folderStatus').textContent = error.message;
  }
}
async function chooseVideoFolder() {
  clearTimeout(folderSearchTimer);
  const revision = ++folderSearchRevision;
  const result = await nativeCall('pickVideoFolder');
  if (revision !== folderSearchRevision || !result) return;
  $('folderQuery').value = '';
  renderVideoFolder(result);
  if (!$('folderQueryRow').hidden) $('folderQuery').focus();
}
$('videoFolder').addEventListener('toggle', () => {
  if ($('videoFolder').open) void searchVideoFolder();
});
$('folderQuery').addEventListener('input', () => {
  clearTimeout(folderSearchTimer);
  folderSearchRevision += 1;
  folderSearchTimer = setTimeout(searchVideoFolder, 250);
});
const optionFor = (code, label) => new Option(label, code);
for (const [code, label] of Object.entries(languageNames)) {
  $('draftSource').add(optionFor(code, label));
  if (code !== 'auto') $('draftTarget').add(optionFor(code, label));
}
$('fileDraft').addEventListener('change', (event) => {
  if (timeUi || !draftOptions || draftActionBusy) return;
  const property = ({ draftLocal: 'mode', draftPersonal: 'mode', draftTranslation: 'translation', draftSource: 'source', draftTarget: 'target' })[event.target.id];
  if (!property) return;
  draftOptions[property] = event.target.value;
  if (property === 'mode' || property === 'translation') fileKeyFailed = false;
  rememberDraftChoices();
  syncFileDraft();
});

async function pickCloudVideo(cloudMode) {
  const navigation = navigationRevision;
  await flushSave();
  const selected = await nativeCall('pickVideo', { settings: savedSettings, cloudMode });
  await refresh();
  if (selected) {
    if (navigation === navigationRevision) await openPrepared(selected.job?.id || selected.id);
    message('영상이 준비되었습니다. 설정을 확인하고 생성 시작을 눌러 주세요.');
  } else {
    message('영상 선택을 취소했습니다.');
  }
}

for (const [id, action] of Object.entries({
  startNewJob: () => show('video'),
  navVideo: () => show('video'), navJobs: () => show('jobs'), navResults: () => show('results'), navSettings: () => show('settings'),
  openDefaultSettings: () => openSettings('defaultSettings'),
  fileGenerationModel: () => nativeCall('openLocalModelManager'),
  fileGenerationApi: openPersonalFileSettings,
  fileGenerationUsePersonal: () => changeConnection(async () => {
    await nativeCall('usePersonalApi');
    connectionModeDraft = null; connectionError = '';
    await refresh();
  }),
  settingsOpenConnection: () => { connectionModeDraft = null; syncConnection(); return openSettings(); },
  settingsOpenDefaults: () => openSettings('defaultSettings'),
  backToJobs: () => show('results'), refreshJobs: refresh,
  openResultJobs: () => show('jobs'), openResultVideo: () => show('video'),
  resultPreview: () => previewAt(0), editResult: () => show('editor'),
  prevJobs: () => { jobsPage -= 1; renderJobs(); $('jobsHeading').scrollIntoView({ block: 'start' }); },
  nextJobs: () => { jobsPage += 1; renderJobs(); $('jobsHeading').scrollIntoView({ block: 'start' }); },
  pickVideo: () => selectFileDraft('pickFileDraft', { kind: 'video' }),
  pickSourceFile: () => selectFileDraft('pickFileDraft', { kind: 'file' }),
  pickVideoFolder: chooseVideoFolder,
  draftSetup: prepareDraftRequirement,
  draftLocalModels: () => withDraftAction(chooseDraftLocalModel),
  draftKeyPage: () => nativeCall('openApiKeyPage'),
  draftKeyCheck: () => withDraftAction(() => runDraftKeyCheck('checkPersonalFileKey')),
  startFileDraft: submitFileDraft,
  pickRelayVideo: () => pickCloudVideo('relay'),
  dismissMessage: () => message(''),
  discardSettings: () => { hydrateSettings(savedSettings); settingsTouched = false; $('discardSettings').disabled = true; $('settingsStatus').textContent = '변경을 취소하고 저장된 설정을 불러왔습니다.'; },
  openApiKeyPage: () => nativeCall('openApiKeyPage'),
  openPrivacyPolicy: () => nativeCall('openPrivacyPolicy'),
  subtitleCheckSubscriptions: async () => showSubscriptionStatus(await nativeCall('getSubscriptionOptions')),
  subtitleRestoreSubscription: async () => showSubscriptionStatus(await nativeCall('restoreSubscription')),
  subtitleManageSubscription: async () => {
    if (!await nativeCall('manageSubscription')) throw new Error('Google Play 구독 관리 화면을 열 수 없습니다.');
  },
  subtitleAdPrivacyOptions: async () => {
    const opened = await nativeCall('openAdPrivacyOptions');
    $('subtitleAdPrivacyStatus').hidden = opened;
    $('subtitleAdPrivacyStatus').textContent = opened ? '' : '현재 변경할 광고 개인정보 선택 항목이 없습니다.';
  },
  checkConnection: async () => {
    checkingConnection = true; connectionError = ''; syncConnection();
    $('connectionStatus').textContent = `${connection.cloudMode === 'relay' ? '테스트 서버' : '개인 API'} 인증과 선택 모델 접근을 확인하고 있습니다…`;
    try { await nativeCall('checkConnection', { settings: readSettings() }); await refresh(); message(`${connection.cloudMode === 'relay' ? '테스트 서버' : 'API 키'} 인증과 모델 접근을 확인했습니다.`); }
    catch (error) { connectionError = `연결을 확인하지 못했습니다: ${error.message}`; throw error; }
    finally { checkingConnection = false; syncConnection(); }
  },
  requestClearKey: () => { $('confirmClearKey').hidden = false; $('cancelClearKey').focus(); },
  cancelClearKey: () => { $('confirmClearKey').hidden = true; $('requestClearKey').focus(); },
  clearKey: () => changeConnection(async () => { await nativeCall('clearKey'); $('apiKey').value = ''; connectionError = ''; $('confirmClearKey').hidden = true; await refresh(); message('이 기기에 저장된 API 키를 삭제했습니다.'); }),
  requestClearReviewRelay: () => { $('reviewRelayCode').value = ''; $('confirmClearReviewRelay').hidden = false; $('cancelClearReviewRelay').focus(); },
  cancelClearReviewRelay: () => { $('confirmClearReviewRelay').hidden = true; $('requestClearReviewRelay').focus(); },
  clearReviewRelay: () => changeConnection(async () => { await nativeCall('clearReviewRelay'); $('reviewRelayCode').value = ''; relayDraftTouched = false; connectionModeDraft = null; connectionError = ''; $('confirmClearReviewRelay').hidden = true; await refresh(); message('이 기기에 저장된 테스트 서버 주소와 접근 코드를 삭제했습니다.'); }),
  jumpToExport: async () => { await show('results'); if (view === 'results') $('exportSection').focus({ preventScroll: true }); },
  prevCue: () => moveSelectedCue(-1),
  nextCue: () => moveSelectedCue(1),
  previewSelectedCue: () => previewAt(Math.round(history.present[selectedIndex].start * 1000)),
  inlinePreview: openInlinePreview,
  openOnDevice: async () => { await flushSave(); await nativeCall('openOnDevice'); },
  openCloudLive: async () => { await flushSave(); await nativeCall('openCloudLive'); },
  openOfflineModel: async () => { await flushSave(); await nativeCall('openLocalModelManager'); },
  importSubtitles: async () => {
    await flushSave();
    const file = await nativeCall('importSubtitles');
    if (!file) return;
    const cues = parseSubtitleFileText(file.text, file.name);
    setLoadedJob(await nativeCall('importCues', { name: file.name, cues }));
    await show('editor');
    await refresh();
  },
  preview: () => previewAt(0), retrySave: async () => { await flushSave(); message('변경 내용을 기기에 저장했습니다.'); },
  prevPage: () => changePage(-1), nextPage: () => changePage(1),
  undo: () => { if (!editable()) return; history = undoEdit(history); revision += 1; scheduleSave(); renderCues(); },
  redo: () => { if (!editable()) return; history = redoEdit(history); revision += 1; scheduleSave(); renderCues(); },
})) $(id).addEventListener('click', (event) => { void run(event.currentTarget, action); });
$('jobsSearch').addEventListener('input', () => { jobsSearchQuery = $('jobsSearch').value; jobsPage = 0; renderJobs(); });
$('jobsQuickFilters').addEventListener('click', (event) => {
  const control = event.target.closest('button[data-job-filter]');
  if (!control) return;
  jobsStatusFilter = control.dataset.jobFilter;
  jobsPage = 0;
  renderJobs();
});
$('jobsSort').addEventListener('change', () => { jobsSortMode = $('jobsSort').value; jobsPage = 0; renderJobs(); });
$('preparedJobSelector').addEventListener('change', () => { preparedJobId = $('preparedJobSelector').value; renderJobs(); focusJob(preparedJobId); });
$('resultJobSelector').addEventListener('change', () => {
  const jobId = $('resultJobSelector').value;
  $('resultJobSelector').value = current?.id || '';
  void loadCurrentJob(jobId).catch((error) => { renderResults(); message(error.message || String(error), true); });
});
$('cueSearch').addEventListener('input', () => { page = 0; selectedIndex = -1; renderCues(); });
$('cueFilter').addEventListener('change', () => { page = 0; selectedIndex = -1; renderCues(); });
async function exportCues(job, cues, format) {
  const text = format === 'json' ? toSubtitleJson(cues) : format === 'vtt' ? formatVtt(cues) : formatSrt(cues);
  const mime = { srt: 'application/x-subrip', vtt: 'text/vtt', json: 'application/json' }[format];
  const result = await nativeCall('export', { name: `${sanitizeFileBase(job.name)}.${format}`, mime, text });
  const saved = result === true || result?.saved === true;
  if (!saved && result !== null && result !== false && result?.saved !== false) {
    throw new Error('파일 저장 결과를 확인하지 못했습니다. 다시 저장해 주세요.');
  }
  message(saved ? `${format.toUpperCase()} 자막 파일을 저장했습니다.` : `${format.toUpperCase()} 자막 저장을 취소했습니다.`);
  return saved;
}
async function deleteCompletedJob(jobId) {
  await runJobAction(jobId, async () => {
    await flushSave();
    await nativeCall('deleteJob', { jobId });
    pendingDeletionId = '';
    jobs = jobs.filter((job) => job.id !== jobId);
    jobCards.delete(jobId);
    if (current?.id === jobId) {
      current = null;
      history = createEditHistory();
      savedRevision = revision = 0;
    }
    jobFingerprint = '';
    renderJobs();
    renderResults();
    await show('jobs');
    await refresh();
    message('완료된 작업 기록을 삭제했습니다. 원본 영상은 유지됩니다.');
  });
}
async function exportJob(jobId) {
  await runJobAction(jobId, async () => {
    await flushSave();
    const loaded = await nativeCall('loadJob', { jobId });
    if (!loaded?.job || loaded.job.status !== 'completed') throw new Error('완료된 작업의 자막을 확인한 뒤 다시 저장해 주세요.');
    if (!loaded.cues?.length) throw new Error('저장할 자막이 없습니다.');
    await exportCues(loaded.job, loaded.cues, 'srt');
  });
}
document.querySelectorAll('[data-export]').forEach((node) => node.addEventListener('click', () => run(node, async () => {
  if (resultExportInFlight || changingJob || refreshingResultId === current?.id || !current || !history.present.length) return;
  const job = current;
  const format = node.dataset.export;
  const formatLabel = format.toUpperCase();
  const status = $('resultExportStatus');
  const isSelectedResult = () => current?.id === job.id && status.dataset.jobId === job.id;
  const updateStatus = (state, text) => {
    if (!isSelectedResult()) return;
    status.hidden = false;
    status.dataset.state = state;
    status.dataset.format = format;
    status.classList.toggle('error-text', state === 'error');
    status.textContent = text;
  };
  resultExportInFlight = true;
  syncEditorButtons();
  updateStatus('pending', `${formatLabel} 파일 저장을 준비하고 있습니다…`);
  try {
    await flushSave();
    if (!isSelectedResult() || changingJob || refreshingResultId === job.id) return;
    updateStatus('pending', `${formatLabel} 파일 저장 위치를 선택하고 있습니다…`);
    const saved = await exportCues(job, history.present, format);
    updateStatus(saved ? 'success' : 'cancelled',
      saved ? `${formatLabel} 파일을 저장했습니다.` : `${formatLabel} 파일 저장을 취소했습니다.`);
  } catch (error) {
    updateStatus('error', `${formatLabel} 파일을 저장하지 못했습니다. 다시 시도해 주세요. ${error.message}`);
    throw error;
  } finally {
    resultExportInFlight = false;
    syncEditorButtons();
  }
})));
document.addEventListener('visibilitychange', () => {
  renderPlayUpdate();
  if (!document.hidden) void refresh(); else void flushSave().catch(() => {});
});
setInterval(() => { if (!document.hidden) void refresh(); }, 3500);
if (typeof ResizeObserver === 'function') {
  const layoutObserver = new ResizeObserver(updateFeedbackSpace);
  layoutObserver.observe($('editorFeedback'));
  layoutObserver.observe(document.querySelector('.app-nav'));
}
window.addEventListener('resize', () => {
  updateFeedbackSpace();
  keepFocusedEditorControlVisible();
});
updateFeedbackSpace();
void refresh().then(async () => {
  if (window.location.href !== 'https://appassets.androidplatform.net/assets/web/index.html') return;
  playUpdatePolicy = await import('./play-update-policy.js');
  await nativeCall('playUpdate', { operation: 'ready' });
}).catch(() => {});
