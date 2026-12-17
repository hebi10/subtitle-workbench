// Browser verification fixture only. This file is never loaded by index.html.
// Inject before app.js in a local browser test; no network/API requests are made.
(() => {
  const cue = (index) => ({ start: index * 3, end: index * 3 + 2.8, original: `Original subtitle ${index + 1}`, translated: `테스트 번역 자막 ${index + 1}` });
  const originalSettings = { sourceLanguage: 'en', targetLanguage: 'ko', translate: true, translationModel: 'original-model' };
  const completed = { id: 'complete-1', uri: 'content://fixture/video', name: '150분 인터뷰 테스트.mp4', durationMs: 9000000, updatedAt: 1, status: 'completed', stage: 'completed', completedChunks: 22, totalChunks: 22, settings: originalSettings };
  const partial = { id: 'partial-1', uri: 'content://fixture/partial', name: '이어하기 테스트.mp4', durationMs: 9000000, status: 'paused', stage: 'transcribing', completedChunks: 2, totalChunks: 22, settings: originalSettings, progress: { percent: 12.5, processedMs: 840000, transcribedChunks: 3, translatedChunks: 2, currentChunk: 3, batchCompleted: 2, batchTotal: 5, extractionPercent: null, elapsedMs: 125000, lastSavedAt: Date.now(), message: '번역 응답을 기다리는 중' } };
  const state = { jobs: [completed, partial], hasPersonalKey: true, cloudMode: 'personal', reviewRelay: { url: '', hasCode: false }, keyCheck: null, cues: { 'complete-1': Array.from({ length: 27 }, (_, index) => cue(index)), 'partial-1': [cue(0), cue(1)] }, calls: [], failSave: false, failConnection: false };
  Object.defineProperty(state, 'hasKey', {
    enumerable: true,
    get: () => state.cloudMode === 'relay' ? state.reviewRelay.hasCode : state.hasPersonalKey,
    set: (value) => { if (state.cloudMode === 'relay') state.reviewRelay.hasCode = Boolean(value); else state.hasPersonalKey = Boolean(value); },
  });
  const pinnedSettings = (settings) => ({ ...settings, _cloudMode: state.cloudMode, ...(state.cloudMode === 'relay' ? { _relayOrigin: state.reviewRelay.url } : {}) });
  const sameDestination = (settings = {}) => (settings._cloudMode || 'personal') === state.cloudMode && (state.cloudMode !== 'relay' || settings._relayOrigin === state.reviewRelay.url);
  let fileGeneration = JSON.parse(sessionStorage.getItem('mockNative.fileGeneration') || 'null');
  Object.defineProperty(state, 'fileGeneration', {
    get: () => fileGeneration ?? { mode: state.cloudMode === 'personal' && state.hasPersonalKey ? 'personal' : 'unset', model: null },
    set: (value) => { fileGeneration = value; },
  });
  window.mockNative = state;
  state.fileDraft = JSON.parse(sessionStorage.getItem('mockNative.fileDraft') || 'null');
  const setFileDraft = draft => {
    state.fileDraft = draft;
    if (draft) sessionStorage.setItem('mockNative.fileDraft', JSON.stringify(draft));
    else sessionStorage.removeItem('mockNative.fileDraft');
    return { fileDraft: draft };
  };
  state.settings = JSON.parse(sessionStorage.getItem('mockNative.settings') || 'null') || { sourceLanguage: 'auto', targetLanguage: 'ko', translate: true, translationModel: 'gpt-6-luna', sttModel: 'whisper-1' };
  // Paid browser regressions opt in before initial status. No Play, server, or credential calls.
  const products = Array.from({ length: 16 }, (_, index) => ({
    minutes: 30 + index * 10, price: ((3 + index) * 500).toLocaleString('en-US') + '원',
  }));
  state.paidEnabled = sessionStorage.getItem('mockNative.paidEnabled') === 'true';
  state.timeAccount = { configured: true, signedIn: false, accountId: '', availableMinutes: null, heldMinutes: 0,
    refundOffsetMinutes: 0, receiptRevision: 0,
    history: [], products: [], pending: false, busy: false, stale: false, message: '' };
  if (state.paidEnabled) state.settings = { sourceLanguage: 'auto', targetLanguage: 'ko', translate: false };
  const visibleJobs = () => state.jobs
    .filter(job => !state.paidEnabled || job.settings?.transcriptionEngine !== 'paid'
      || job.settings.accountId === state.timeAccount.accountId)
    .map(job => ({ ...job, cueCount: state.cues[job.id]?.length ?? null }));
  const hold = params => {
    const account = state.timeAccount;
    if (!account.signedIn || params.accountId !== account.accountId || !Number.isInteger(params.minutes)
      || params.minutes <= 0 || account.availableMinutes < params.minutes) throw new Error('사용 시간을 다시 확인해 주세요.');
    account.availableMinutes -= params.minutes;
    account.heldMinutes += params.minutes;
    account.history.unshift({ type: 'hold', minutes: params.minutes, createdAt: Date.now() });
    return { accountId: account.accountId, transcriptionEngine: 'paid', minutes: params.minutes };
  };
  window.Native = { postMessage(raw) {
    const { id, method, params } = JSON.parse(raw);
    state.calls.push({ id, method, params: method === 'setKey' ? { keySupplied: Boolean(params.key) } : method === 'setReviewRelay' ? { url: params.url, codeSupplied: Boolean(params.code) } : params });
    setTimeout(() => {
      try {
        let result = true;
        const job = state.jobs.find((item) => item.id === params.jobId);
        if (['setKey', 'clearKey', 'usePersonalApi', 'setReviewRelay', 'clearReviewRelay'].includes(method) && state.jobs.some((item) => ['running', 'queued'].includes(item.status))) throw new Error('실행 또는 대기 중인 작업을 일시정지해 주세요.');
        switch (method) {
          case 'getSubscriptionOptions': result = state.subscriptionOptions ?? { available: false, purchaseEnabled: false, entitlementVerified: false, plans: [] }; break;
          case 'setAdScreen': if (params.screen !== 'editor') state.inlinePreviewJob = null; result = true; break;
          case 'openAdPrivacyOptions': result = true; break;
          case 'timeSheet': state.sheetOpen = params.open; break;
          case 'timeLogin':
            Object.assign(state.timeAccount, { signedIn: true, accountId: 'fixture-owner',
              availableMinutes: state.loginBalance ?? 0, products });
            result = state.timeAccount; break;
          case 'timeLogout':
            Object.assign(state.timeAccount, { signedIn: false, accountId: '', availableMinutes: null,
              refundOffsetMinutes: 0, receiptRevision: 0, products: [], history: [] });
            result = state.timeAccount; break;
          case 'timeCheckUpdate': break;
          case 'timeDelete': result = state.timeAccount; break;
          case 'timeRefresh':
            if (state.failTimeRefresh) throw new Error('잔액을 확인하지 못했습니다.');
            result = state.timeAccount; break;
          case 'timeBuy': {
            const account = state.timeAccount;
            if (!account.signedIn || params.accountId !== account.accountId || account.pending || account.stale ||
              params.availableMinutes !== account.availableMinutes || params.refundOffsetMinutes !== account.refundOffsetMinutes ||
              params.receiptRevision !== account.receiptRevision ||
              !account.products.some(item => item.minutes === params.minutes && item.price === params.price)) throw new Error('결제 조건을 확인하세요.');
            if (state.purchasePending) account.pending = true;
            else {
              const applied = Math.min(account.refundOffsetMinutes, params.minutes);
              account.refundOffsetMinutes -= applied;
              account.availableMinutes += params.minutes - applied;
              account.receiptRevision++;
              account.history.unshift({ type: 'credit', minutes: params.minutes, createdAt: Date.now() });
            }
            result = account; break;
          }
          case 'timeCancel':
            state.timeAccount.availableMinutes += job.settings.minutes;
            state.timeAccount.heldMinutes -= job.settings.minutes;
            job.status = 'error'; job.settings.released = true;
            break;
          case 'timeTranslate': {
            if (job.updatedAt !== params.updatedAt) throw new Error('저장한 자막을 다시 확인해 주세요.');
            const settings = { ...hold(params), translate: true, targetLanguage: params.targetLanguage };
            state.jobs.push({ ...job, id: params.requestId, settings, status: 'queued', stage: 'translating' });
            state.cues[params.requestId] = [];
            result = { jobId: params.requestId }; break;
          }
          case 'status': result = { jobs: visibleJobs(), hasKey: state.hasKey, hasPersonalKey: state.hasPersonalKey,
            cloudMode: state.cloudMode, reviewRelay: state.reviewRelay, keyCheck: state.keyCheck,
            settings: state.settings, fileGeneration: state.fileGeneration, fileDraft: state.fileDraft,
            localTranslationTrial: state.localTranslationTrial, maxDurationMs: 10800000,
            paidEnabled: state.paidEnabled, timeAccount: state.timeAccount, versionName: '0.0-test' }; break;
          case 'getSettings': result = state.settings; break;
          case 'setFileGenerationMode':
            state.fileGeneration = { ...state.fileGeneration, mode: params.mode };
            sessionStorage.setItem('mockNative.fileGeneration', JSON.stringify(state.fileGeneration));
            break;
          case 'setSettings': if (state.settings.translationModel !== params.settings.translationModel) state.keyCheck = null; state.settings = params.settings; sessionStorage.setItem('mockNative.settings', JSON.stringify(state.settings)); break;
          case 'setKey': state.hasPersonalKey = Boolean(params.key); state.cloudMode = 'personal'; state.keyCheck = null; break;
          case 'clearKey': state.hasPersonalKey = false; state.keyCheck = null; break;
          case 'usePersonalApi': state.cloudMode = 'personal'; state.keyCheck = null; break;
          case 'setReviewRelay': {
            const url = new URL(params.url);
            const host = url.hostname;
            if (!params.url.startsWith('https://') || url.protocol !== 'https:' || url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash
              || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host) || host.includes('openai') || /\.(?:localhost|local|internal|lan|home|test|invalid|example|onion|arpa)$/.test(host)
              || params.code && (!/^[A-Za-z0-9_-]{43,128}$/.test(params.code) || /^sk-/i.test(params.code))) throw new Error('HTTPS 서버 주소와 전용 테스트 접근 코드를 확인해 주세요.');
            if (!params.code && (!state.reviewRelay.hasCode || state.reviewRelay.url !== url.origin)) throw new Error('다른 서버 주소에는 새 테스트 접근 코드를 입력해 주세요.');
            state.reviewRelay = { url: url.origin, hasCode: true }; state.cloudMode = 'relay'; state.keyCheck = null; break;
          }
          case 'clearReviewRelay': state.reviewRelay = { url: '', hasCode: false }; state.cloudMode = 'personal'; state.keyCheck = null; break;
          case 'checkConnection': if (state.failConnection) throw new Error('테스트 모델에 접근할 수 없습니다. 모델 이름을 확인해 주세요.'); result = state.keyCheck = { checkedAt: Date.now(), cloudMode: state.cloudMode, ...(state.cloudMode === 'relay' ? { relayOrigin: state.reviewRelay.url } : {}), transcriptionModel: params.settings.sttModel || 'whisper-1', translationModel: params.settings.translationModel, message: '키 인증과 모델 접근 확인' }; break;
          case 'openApiKeyPage': break;
          case 'openPrivacyPolicy': break;
          case 'pickFileDraft': {
            if (state.failNextPick) { const reason = state.failNextPick; state.failNextPick = false; throw new Error(typeof reason === 'string' ? reason : '테스트 영상 선택 실패'); }
            if (state.cancelNextPick) { state.cancelNextPick = false; result = { fileDraft: null }; break; }
            result = setFileDraft({ id: 'draft-' + state.calls.length, name: '선택한 영상.mp4', durationMs: state.pickDurationMs ?? 30000, needsReselect: false });
            break;
          }
          case 'selectRecentFileDraft':
            if (!job?.uri) throw new Error('같은 영상을 다시 선택해 주세요.');
            result = setFileDraft({ id: 'draft-' + state.calls.length, name: job.name, durationMs: job.durationMs, needsReselect: false });
            break;
          case 'saveFileDraftChoices':
            result = state.fileDraft?.id === params.draftId;
            if (result) setFileDraft({ ...state.fileDraft, choices: { ...params.choices } });
            break;
          case 'pickVideoFolder':
            state.videoFolder = { folderName: '촬영 영상', items: [{ id: 'folder-1', name: '촬영 영상.mp4', modifiedAt: 1 }] };
            result = state.videoFolder;
            break;
          case 'searchVideoFolder':
            result = { folderName: state.videoFolder?.folderName || '', items: (state.videoFolder?.items || []).filter(item => item.name.includes(params.query)) };
            break;
          case 'selectFolderFileDraft': {
            const item = state.videoFolder?.items.find(item => item.id === params.id);
            if (!item) throw new Error('영상 파일을 다시 선택해 주세요.');
            result = setFileDraft({ id: 'draft-' + state.calls.length, name: item.name, durationMs: 5000, needsReselect: false });
            break;
          }
          case 'registerPersonalKey':
          case 'checkPersonalFileKey':
            if (state.cancelNextKey) { state.cancelNextKey = false; result = null; break; }
            state.hasPersonalKey = true; state.cloudMode = 'personal';
            if (state.failConnection) throw new Error('API 연결을 확인하지 못했습니다.');
            result = state.keyCheck = { checkedAt: Date.now(), cloudMode: 'personal' };
            break;
          case 'checkLocalTranslation':
            result = Boolean(state.localTranslationReady);
            break;
          case 'prepareLocalTranslation':
            state.localTranslationReady = result = true;
            break;
          case 'startFileDraft': {
            if (!state.fileDraft || state.fileDraft.id !== params.draftId || state.fileDraft.needsReselect) throw new Error('같은 영상을 다시 선택해 주세요.');
            if ((params.mode === 'personal' || params.settings.translationEngine === 'personal') && !state.hasPersonalKey) throw new Error('API 키를 등록해 주세요.');
            const draft = state.fileDraft;
            if (params.mode === 'local') { result = { local: true }; break; }
            const paid = params.mode === 'paid' ? hold(params) : {};
            setFileDraft(null);
            const started = { ...partial, id: 'file-job-' + state.calls.length, name: draft.name, durationMs: draft.durationMs, status: 'queued', stage: 'extracting', completedChunks: 0, totalChunks: 1, settings: { ...params.settings, ...paid, _cloudMode: 'personal' }, progress: null };
            state.jobs.push(started);
            state.cues[started.id] = [];
            result = { job: started, cues: [] };
            break;
          }
          case 'pickVideo': {
            if (params.cloudMode && params.cloudMode !== state.cloudMode) throw new Error('선택한 연결을 활성화해 주세요.');
            const replacement = params.replaceJobId ? state.jobs.find((item) => item.id === params.replaceJobId) : null;
            if (params.replaceJobId && (!replacement || replacement.status !== 'paused' || replacement.stage !== 'ready' || replacement.completedChunks || state.cues[replacement.id]?.length)) throw new Error('생성을 시작하지 않은 준비 작업만 변경할 수 있습니다.');
            if (state.failNextPick) { const reason = state.failNextPick; state.failNextPick = false; throw new Error(typeof reason === 'string' ? reason : '테스트 영상 선택 실패'); }
            if (state.cancelNextPick) { state.cancelNextPick = false; result = null; break; }
            const ready = { ...partial, id: replacement?.id || `ready-${state.jobs.filter((item) => item.id.startsWith('ready-')).length + 1}`, name: replacement ? '다시 선택한 영상.mp4' : '선택한 영상.mp4', status: 'paused', stage: 'ready', completedChunks: 0, settings: pinnedSettings(params.settings), progress: { percent: 0, processedMs: 0, transcribedChunks: 0, translatedChunks: 0, currentChunk: 0, batchCompleted: 0, batchTotal: 0, extractionPercent: null, elapsedMs: 0, lastSavedAt: 0 } };
            if (replacement) state.jobs[state.jobs.indexOf(replacement)] = ready; else state.jobs.push(ready);
            state.cues[ready.id] = []; result = { job: ready, cues: [] }; break;
          }
          case 'updatePreparedSettings':
            if (!job || job.status !== 'paused' || job.stage !== 'ready' || job.completedChunks || state.cues[job.id]?.length) throw new Error('생성을 시작하지 않은 준비 작업만 변경할 수 있습니다.');
            job.settings = { ...params.settings, _cloudMode: job.settings._cloudMode || 'personal', ...(job.settings._relayOrigin ? { _relayOrigin: job.settings._relayOrigin } : {}) }; result = job; break;
          case 'cancelPrepared':
            if (!job || job.status !== 'paused' || job.stage !== 'ready' || job.completedChunks || state.cues[job.id]?.length) throw new Error('생성을 시작하지 않은 준비 작업만 취소할 수 있습니다.');
            state.jobs = state.jobs.filter((item) => item.id !== job.id); delete state.cues[job.id]; break;
          case 'loadJob': result = { job, cues: state.cues[params.jobId] }; break;
          case 'deleteJob': if (!job || job.status !== 'completed') throw new Error('완료된 작업만 삭제할 수 있습니다.'); state.jobs = state.jobs.filter((item) => item.id !== job.id); delete state.cues[job.id]; break;
          case 'saveCues': if (state.failSave) throw new Error('테스트 저장 실패'); if (job.status !== 'completed') throw new Error('완료된 작업만 편집할 수 있습니다.'); state.cues[job.id] = params.cues; job.updatedAt = Date.now(); break;
          case 'resume': if (!sameDestination(job?.settings)) throw new Error('원래 연결로 전환해야 이어할 수 있습니다.'); job.status = 'running'; if (job.stage === 'ready') job.stage = 'extracting'; if (params.translationModel) job.settings = { ...job.settings, translationModel: params.translationModel }; break;
          case 'pause': job.status = 'paused'; break;
          case 'preview': break;
          case 'openInlinePreview':
            if (!job?.uri || job.status !== 'completed') throw new Error('완료된 영상 연결 작업에서만 함께 볼 수 있습니다.');
            state.inlinePreviewJob = job.id; break;
          case 'closeInlinePreview': state.inlinePreviewJob = null; break;
          case 'export': result = state.cancelNextExport ? null : { saved: true }; state.cancelNextExport = false; break;
          case 'openOnDevice': break;
          case 'openCloudLive': break;
          case 'openOfflineModel':
          case 'openLocalModelManager':
          case 'pickLocalVideo': break;
          case 'importSubtitles': result = { name: '가져온 자막.srt', text: '1\n00:00:01,000 --> 00:00:03,000\n가져온 자막입니다.\n' }; break;
          case 'importCues': { const imported = { ...completed, id: `import-${state.jobs.length}`, name: params.name, uri: '', durationMs: 3000 }; state.jobs.push(imported); state.cues[imported.id] = params.cues; result = { job: imported, cues: params.cues }; break; }
          default: throw new Error(`Unknown fixture method: ${method}`);
        }
        window.nativeResult(JSON.parse(JSON.stringify({ id, result })));
      } catch (error) { window.nativeResult({ id, error: error.message }); }
    }, state.methodDelays?.[method] ?? 20);
  } };
})();
