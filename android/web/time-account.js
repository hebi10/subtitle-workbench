import { TIME_LANGUAGES } from './time-languages.js';

const $ = id => document.getElementById(id);
const MIN_CHARGE = 30;
const MAX_CHARGE = 180;
const STEP = 10;
const MAX_DURATION_MS = 180 * 60_000;
const PENDING_PAYMENT = '결제 승인 대기 중입니다. 다시 결제하지 마세요. 승인 후 잔액을 다시 확인해 주세요.';
const eventLabels = {
  credit: '충전', hold: '사용 예약', spend: '사용', release: '예약 해제',
  refund: '환불', adjustment: '조정',
};

export function requiredMinutes(durationMs) {
  if (!Number.isFinite(durationMs) || durationMs <= 0 || durationMs > MAX_DURATION_MS) return null;
  return Math.ceil(durationMs / 60_000);
}

export function topUpPreview(available, offset, quantity) {
  if (![available, offset, quantity].every(Number.isSafeInteger) || available < 0 || offset < 0 ||
      (available > 0 && offset > 0) || quantity < MIN_CHARGE || quantity > MAX_CHARGE || quantity % STEP) return null;
  const applied = Math.min(offset, quantity);
  return { balance: available + quantity - applied, applied, remaining: offset - applied };
}

export function subtitleDuration(cues) {
  const end = cues.reduce((latest, cue) => Math.max(latest, Number(cue.end)), 0);
  // A decimal second can exceed an exact integer millisecond by a tiny fraction.
  return Math.ceil(end * 1000 - 1e-7);
}

const known = code => Object.prototype.hasOwnProperty.call(TIME_LANGUAGES, code);
const language = code => code === 'auto' ? '자동 감지' : known(code) ? TIME_LANGUAGES[code] : '언어 미지정';
const normalize = value => value.normalize('NFKC').toLocaleLowerCase('ko-KR').replace(/\s+/g, '');

// Use completed work already visible on this device. Do not persist another account history.
export function recentLanguages(jobs, accountId, source) {
  if (!accountId) return [];
  const completed = jobs.filter(({ status, settings }) => status === 'completed' &&
    settings?.transcriptionEngine === 'paid' && settings.accountId === accountId &&
    (source ? settings.kind === 'file' : settings.translate === true));
  const time = job => job.createdAt ?? job.updatedAt ?? 0;
  const codes = new Set();
  for (const { settings } of completed.sort((a, b) => time(b) - time(a))) {
    const code = source ? settings.sourceLanguage : settings.targetLanguage;
    if (known(code)) codes.add(code);
    if (codes.size === 3) break;
  }
  return [...codes];
}

let languages;
function languageRows() {
  if (!languages) {
    languages = ['auto', ...Object.keys(TIME_LANGUAGES)].map(code => {
      const name = language(code);
      let local = '';
      if (code !== 'auto' && typeof Intl.DisplayNames === 'function') {
        try { local = new Intl.DisplayNames([code], { type: 'language' }).of(code); }
        catch { /* The installed Android WebView may lack a locale. */ }
      }
      const secondary = local && local !== name && local !== code ? local + ' · ' + code : code;
      return { code, name, secondary, key: normalize(name + ' ' + secondary) };
    });
  }
  return languages;
}

function text(id, value) {
  const node = $(id);
  if (node.textContent !== value) node.textContent = value;
}

function picker(id, code) {
  const value = $(id).querySelector('span');
  const name = language(code);
  if (value.textContent !== name) value.textContent = name;
}

function requestId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = bytes[6] & 15 | 64;
  bytes[8] = bytes[8] & 63 | 128;
  return Array.from(bytes, (byte, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + byte.toString(16).padStart(2, '0')).join('');
}

export function createTimeUi({ nativeCall, refresh, message, renderPlayUpdate, formatDuration, formatSavedAt, changeDraft, translate }) {
  const dialog = $('timeDialog');
  const videoHint = $('timeVideoHint').textContent;
  let account = {};
  let busy = false;
  let running = false;
  let balanceFailed = false;
  let error = '';
  let panel = '';
  let quote = null;
  let quantity = MIN_CHARGE;
  let purchase = null;
  let defaults = null;
  let edited = null;
  let draftChoices = null;
  let resultJob = null;
  let resultDuration = 0;
  let resultTarget = '';
  let languageField = null;
  let visibleJobs = [];
  let confirmation = null;
  let historyKey = '';

  // Default to the protected screen until native status supplies a usable balance.
  document.body.classList.add('time-enabled');
  for (const selector of [
    '.es2-input-options', '#fileGenerationSettings', '.settings-overview', '#settingsEditHeading',
    '#apiSettings', '#defaultSettings', '#dataSettings', '#draftTranscription', '#draftTranscription + .draft-choice',
  ]) document.querySelector(selector).hidden = true;
  for (const id of ['timeVideoHint', 'timeDraft', 'timeAccount', 'timeDefaults', 'timeInfo', 'timeManage']) $(id).hidden = false;
  document.querySelector('.subscription-overview .hint').textContent = '광고 제거 구독과 AI 자막 이용 시간은 별도로 구매합니다.';
  $('startFileDraft').setAttribute('aria-haspopup', 'dialog');

  const ready = () => account.signedIn === true && Boolean(account.accountId);
  const available = () => ready() && !account.stale && !balanceFailed && Number.isSafeInteger(account.availableMinutes) && account.availableMinutes >= 0
    ? account.availableMinutes : null;
  const locked = () => busy || account.busy === true;
  const billingLocked = () => locked() || Boolean(account.pending) || running;
  const balanceLabel = () => !ready() ? '로그인 필요' : available() === null ? '조회 필요' : available() + '분';
  const heldLabel = () => available() !== null && account.heldMinutes > 0 ? '작업에 예약된 시간 ' + account.heldMinutes + '분' : '';
  const product = () => account.products?.find(item => item.minutes === quantity && typeof item.price === 'string' && item.price.trim());

  function accountNote() {
    if (account.configured === false) return account.message || '이용 시간 서비스 준비 중입니다. 기존 자막은 계속 사용할 수 있습니다.';
    if (account.pending) return [account.message, PENDING_PAYMENT].filter(Boolean).join(' ');
    if (account.busy || busy) return '처리 중입니다. 잠시 기다려 주세요.';
    if (balanceFailed) return '잔액을 확인하지 못했습니다. 다시 조회해 주세요.';
    if (account.message) return account.message;
    if (running) return '작업이 끝나거나 일시정지되면 충전과 계정 변경이 가능합니다.';
    if (!ready()) return 'AI 자막 생성과 번역을 이용하려면 Google 계정으로 로그인하세요.';
    return available() === null ? '남은 시간을 다시 조회해 주세요.' : '';
  }

  function history() {
    const rows = available() !== null && Array.isArray(account.history) ? account.history : [];
    const key = JSON.stringify(rows);
    if (key !== historyKey) {
      historyKey = key;
      $('timeHistoryRows').replaceChildren(...rows.map(entry => {
        const row = document.createElement('li');
        const label = document.createElement('span');
        label.textContent = (eventLabels[entry.type] || '시간 변경') + ' · ' + formatSavedAt(entry.createdAt);
        const value = document.createElement('strong');
        value.textContent = entry.minutes + '분';
        row.append(label, value);
        return row;
      }));
    }
    $('timeHistory').hidden = !ready();
    text('timeHistoryEmpty', rows.length ? '' : available() === null ? '내역을 확인하지 못했습니다.' : '아직 충전하거나 사용한 시간이 없습니다.');
  }

  function renderAccount() {
    const unavailable = account.configured === false;
    text('timeVideoHint', unavailable ? 'AI 자막 서비스를 준비 중입니다. 기존 자막은 무료로 불러오고 편집하거나 저장할 수 있습니다.' : videoHint);
    $('timeEntry').hidden = unavailable || document.body.dataset.screen !== 'video';
    $('timeTopUp').hidden = unavailable;
    text('timeEntryBalance', ready() ? balanceLabel() : '이용 시간');
    text('timeBalance', unavailable ? '준비 중' : balanceLabel());
    text('timeHeld', heldLabel());
    text('timeOffset', available() !== null && account.refundOffsetMinutes > 0
      ? '환불 전에 사용한 ' + account.refundOffsetMinutes + '분을 다음 충전에서 먼저 차감합니다.' : '');
    text('timeAccountMessage', accountNote());
    $('timeLogin').hidden = ready() || unavailable;
    $('timeRefresh').hidden = !ready();
    $('timeLogin').disabled = locked() || running || account.configured === false;
    $('timeRefresh').disabled = locked();
    for (const id of ['timeLogout', 'timeDelete']) {
      $(id).hidden = !ready();
      $(id).disabled = locked() || running;
    }
    $('timeClearKey').disabled = locked() || running;
    $('timeClearModels').disabled = $('timeClearRelay').disabled = locked() || running;
    $('timeEntry').disabled = busy;
    $('timeTopUp').disabled = busy || Boolean(account.pending);
    history();
  }

  function renderDefaults() {
    text('timeDefaultSummary', language(defaults.sourceLanguage) + (defaults.translate ? ' → ' + language(defaults.targetLanguage) : ' · 번역 안 함'));
    picker('timeDefaultSource', edited.sourceLanguage);
    picker('timeDefaultTarget', edited.targetLanguage);
    $('timeDefaultTranslate').checked = edited.translate;
    $('timeDefaultTarget').hidden = !edited.translate;
    $('timeDefaultSave').disabled = busy || JSON.stringify(defaults) === JSON.stringify(edited);
  }

  function update(state) {
    account = state.timeAccount || {};
    visibleJobs = state.jobs || [];
    if (languageField && languageField.owner !== account.accountId) close();
    if (quote?.sourceOwner && quote.sourceOwner !== account.accountId && dialog.open) close();
    running = state.jobs?.some(job => ['running', 'queued'].includes(job.status)) === true;
    if (!defaults) {
      const saved = state.settings || {};
      defaults = {
        sourceLanguage: known(saved.sourceLanguage) ? saved.sourceLanguage : 'auto',
        targetLanguage: known(saved.targetLanguage) ? saved.targetLanguage : 'ko',
        translate: saved.translate === true,
      };
      edited = { ...defaults };
    }
    $('timeOldKey').hidden = state.hasPersonalKey !== true;
    $('timeClearModels').hidden = state.hasOldModels !== true;
    $('timeClearRelay').hidden = state.hasOldRelay !== true;
    text('timeVersion', state.versionName ? '자막라인 ' + state.versionName : '자막라인');
    renderAccount();
    renderDefaults();
    renderDialog();
  }

  function draftOptions(previous) {
    const saved = previous?.mode === 'paid' ? previous : null;
    const include = saved ? saved.translation === 'paid' : defaults.translate;
    return {
      mode: 'paid', translation: include ? 'paid' : 'none',
      source: saved?.source === 'auto' || known(saved?.source) ? saved.source : defaults.sourceLanguage,
      target: known(saved?.target) ? saved.target : defaults.targetLanguage,
    };
  }

  function draft(file, choices, working) {
    draftChoices = choices;
    const minutes = requiredMinutes(file.durationMs);
    picker('timeSource', choices.source);
    picker('timeTarget', choices.target);
    $('timeTranslateDraft').checked = choices.translation === 'paid';
    $('timeTarget').hidden = !$('timeTranslateDraft').checked;
    for (const id of ['timeSource', 'timeTarget', 'timeTranslateDraft']) $(id).disabled = working;
    const hint = file.needsReselect ? '같은 영상을 다시 선택해 주세요.'
      : file.durationMs > MAX_DURATION_MS ? '영상은 최대 180분까지 처리할 수 있습니다.'
      : !minutes ? '영상 길이를 확인할 수 없습니다. 다시 선택해 주세요.'
      : file.requiresCopy ? '시작할 때 영상 사본 저장을 확인합니다.' : '';
    text('draftReadiness', hint);
    text('timeEstimate', minutes ? '예상 사용 시간 ' + minutes + '분' + (choices.translation === 'paid' ? ' · 번역 포함' : '') : '');
    text('startFileDraft', '사용 시간 확인');
    $('startFileDraft').disabled = !minutes || file.needsReselect || working;
  }

  function result(job, cues, loading) {
    if (!job || job.status !== 'completed' || !cues.length) {
      resultJob = null;
      $('timeResult').hidden = true;
      return;
    }
    if (resultJob?.id !== job.id) {
      $('timeResult').open = false;
      resultTarget = defaults.targetLanguage;
    }
    resultJob = job;
    resultDuration = subtitleDuration(cues);
    const minutes = requiredMinutes(resultDuration);
    $('timeResult').hidden = false;
    picker('timeResultTarget', resultTarget);
    $('timeResultStart').disabled = !minutes || loading;
    text('timeResultStart', minutes ? '번역 시간 확인 · ' + minutes + '분' :
      resultDuration > MAX_DURATION_MS ? '최대 180분까지 번역 가능' : '자막 시간을 확인해 주세요');
  }

  function switchPanel(next, title) {
    error = '';
    panel = next;
    text('timeTitle', title);
    $('timeLanguageSearch').hidden = panel !== 'language';
    $('timePurchase').hidden = panel !== 'purchase';
    $('timeQuote').hidden = panel !== 'quote';
    renderDialog();
    if (dialog.open) {
      dialog.scrollTop = 0;
      $('timeTitle').focus({ preventScroll: true });
    }
  }

  function present(next, title) {
    if (dialog.open || busy) return false;
    switchPanel(next, title);
    dialog.showModal();
    dialog.scrollTop = 0;
    $('timeTitle').focus({ preventScroll: true });
    renderPlayUpdate();
    void nativeCall('timeSheet', { open: true }).catch(() => {
      error = '화면을 준비할 수 없습니다. 닫고 다시 시도해 주세요.';
      renderDialog();
    });
    return true;
  }

  function close() {
    dialog.close();
    if (languageField) {
      $('timeLanguageOptions').replaceChildren();
      $('timeLanguageQuery').value = '';
    }
    panel = '';
    quote = purchase = confirmation = languageField = null;
    error = '';
    void nativeCall('timeSheet', { open: false }).catch(() => {});
    renderPlayUpdate();
  }

  function back() {
    if (!dialog.open) return false;
    if (busy) return true;
    if (panel === 'purchase' && quote) switchPanel('quote', quote.title);
    else close();
    return true;
  }

  function showPurchase() {
    const deficit = quote && available() !== null ? quote.minutes - available() + account.refundOffsetMinutes : 0;
    quantity = Math.min(MAX_CHARGE, Math.max(MIN_CHARGE, Math.ceil(deficit / STEP) * STEP));
    purchase = null;
    if (quote) switchPanel('purchase', '이용 시간 충전');
    else if (!present('purchase', '이용 시간 충전')) return;
    if (ready() && !locked()) void perform(refreshBalance);
  }

  function quotePanel() {
    const before = available();
    const deficit = before === null ? null : quote.minutes - before + account.refundOffsetMinutes;
    text('timeFile', quote.name);
    text('timeSelection', formatDuration(quote.durationMs) + ' · ' + quote.description);
    text('timeCost', quote.minutes + '분');
    text('timeBefore', balanceLabel());
    text('timeAfterLabel', deficit > 0 ? (account.refundOffsetMinutes ? '환불 차감 포함 부족분' : '부족한 시간') : '사용 후 잔액');
    text('timeAfter', deficit === null ? '조회 필요' : Math.abs(deficit) + '분');
    text('timeTransfer', quote.transfer);
    if (!ready() || before === null) return null;
    if (deficit > 0 && account.pending)
      return { label: '결제 확인 중', disabled: true, retry: true };
    if (account.salesEnabled === false)
      return { label: '점검 중', note: accountNote(), disabled: true, retry: true };
    return deficit > 0
      ? { label: '충전하기', run: showPurchase }
      : { label: quote.minutes + '분 사용해 ' + quote.action, run: () => perform(confirmJob) };
  }

  function verifiedPurchase() {
    return purchase && account.accountId === purchase.accountId && !account.pending && !account.busy &&
      available() !== null && account.receiptRevision > purchase.receiptRevision;
  }

  function purchasePanel() {
    text('timePurchaseBalance', balanceLabel());
    text('timePurchaseHeld', heldLabel());
    text('timeQuantity', quantity + '분');
    const offer = product();
    const price = offer?.price;
    text('timePrice', price || '가격 확인 필요');
    const won = /[원₩]/.test(price || '') ? Number(price.replace(/[^0-9]/g, '')) : null;
    text('timeUnitPrice', won === quantity * 50 ? '10분당 500원' : '');
    const balance = available();
    const preview = topUpPreview(balance, account.refundOffsetMinutes, quantity);
    const purchased = verifiedPurchase();
    const offsetNotice = preview?.applied && !purchased
      ? '이전 환불로 이번 충전에서 ' + preview.applied + '분을 먼저 차감합니다.'
        + (preview.remaining ? ' 다음 충전에서 ' + preview.remaining + '분을 더 차감할 예정입니다.' : '')
        + (preview.balance === 0 ? ' 이번 결제 후 사용 가능한 시간은 0분입니다.' : '') : '';
    text('timePurchaseOffset', offsetNotice);
    text('timeTotal', preview ? (purchased ? balance : preview.balance) + '분' : '조회 필요');
    $('timeMinus').disabled = billingLocked() || Boolean(purchase) || quantity === MIN_CHARGE;
    $('timePlus').disabled = billingLocked() || Boolean(purchase) || quantity === MAX_CHARGE;
    if (purchased) {
      return { label: quote ? '사용 시간 다시 확인' : '닫기', note: '남은 시간이 갱신되었습니다.', done: true, run: back };
    }
    if (!ready() || !preview || !Number.isSafeInteger(account.receiptRevision)) return null;
    if (account.salesEnabled === false)
      return { label: '점검 중', note: accountNote(), disabled: true, retry: true };
    if (account.pending || account.busy || !price || purchase) {
      const note = account.pending ? PENDING_PAYMENT
        : purchase ? '승인과 충전 여부를 확인한 뒤 다시 시도해 주세요.' : 'Google Play 가격을 확인하지 못했습니다.';
      return { label: account.pending || purchase ? '결제 확인 중' : '가격 확인 필요', note, disabled: true, retry: true };
    }
    const order = { accountId: account.accountId, minutes: quantity, price, availableMinutes: balance,
      refundOffsetMinutes: account.refundOffsetMinutes, receiptRevision: account.receiptRevision };
    return {
      label: price + ' 결제하기', disabled: billingLocked(),
      run: () => perform(async () => {
        if (account.accountId !== order.accountId || product()?.price !== price || account.pending || running) {
          throw new Error('계정과 결제 금액을 다시 확인해 주세요.');
        }
        purchase = order;
        const response = await nativeCall('timeBuy', order);
        account = response;
        if (!account.pending && !account.busy && account.message && !verifiedPurchase()) purchase = null;
        await refresh();
      }),
    };
  }

  let dialogAction;
  function renderDialog() {
    if (!panel) return;
    $('timeClose').disabled = busy;
    $('timeReturn').hidden = panel !== 'purchase' || !quote || Boolean(purchase);
    $('timeReturn').disabled = busy;
    $('timeConfirm').hidden = panel === 'language';
    $('timeRetry').hidden = true;
    if (panel === 'language') {
      text('timeDialogStatus', '');
      return;
    }
    let action;
    if (panel === 'confirm') {
      action = { label: confirmation.label, note: confirmation.body, run: () => perform(confirmation.apply) };
    } else {
      action = panel === 'quote' ? quotePanel() : purchasePanel();
      if (!action && !ready()) {
        action = { label: 'Google 계정으로 로그인', disabled: running, run: () => perform(login) };
      } else if (!action) {
        action = { label: '잔액 다시 확인', run: () => perform(refreshBalance) };
      }
    }
    dialogAction = action.run;
    const unavailable = panel !== 'confirm' && account.configured === false;
    $('timeConfirm').disabled = unavailable || locked() || Boolean(action.disabled);
    $('timeRetry').hidden = !action.retry || unavailable;
    $('timeRetry').disabled = locked();
    text('timeConfirm', unavailable ? '서비스 준비 중' : action.label);
    if (action.done) $('timeReturn').hidden = true;
    const status = panel === 'confirm' ? action.note : accountNote() || action.note || '';
    text('timeDialogStatus', error && account.pending && panel === 'purchase' ? error + ' ' + PENDING_PAYMENT : error || status);
    $('timeDialogStatus').classList.toggle('error-text', Boolean(error));
  }

  async function perform(task) {
    if (busy) return;
    busy = true;
    error = '';
    renderAccount();
    renderDefaults();
    renderDialog();
    renderPlayUpdate();
    try {
      await task();
    } catch (reason) {
      const problem = reason.message || '요청을 완료하지 못했습니다. 다시 확인해 주세요.';
      if (dialog.open) error = problem;
      else message(problem, true);
    } finally {
      busy = false;
      renderAccount();
      renderDefaults();
      renderDialog();
      renderPlayUpdate();
    }
  }

  async function refreshBalance() {
    try {
      account = await nativeCall('timeRefresh');
      balanceFailed = false;
      if (purchase && !account.pending && !account.busy && available() !== null && !verifiedPurchase()) {
        purchase = null;
      }
    } catch (reason) {
      balanceFailed = true;
      throw reason;
    }
  }

  async function login() {
    account = await nativeCall('timeLogin');
    balanceFailed = false;
    await refresh();
  }

  function openQuote(request) {
    const minutes = requiredMinutes(request.durationMs);
    if (!minutes || busy || dialog.open) return;
    quote = { ...request, minutes };
    if (!present('quote', quote.title)) return;
    if (ready() && !locked()) void perform(refreshBalance);
  }

  async function confirmJob() {
    const selected = quote;
    const accountId = account.accountId;
    const before = available();
    if (!selected || !ready() || before === null || before < selected.minutes) return;
    await refreshBalance();
    if (selected !== quote || !ready() || accountId !== account.accountId || before !== available() || account.busy) {
      throw new Error('계정이나 잔액이 변경되었습니다. 사용 시간을 다시 확인해 주세요.');
    }
    try {
      await selected.submit({ minutes: selected.minutes, accountId });
      close();
    } finally {
      // A refresh error after acceptance must never encourage resubmitting the same charge.
      try { await refreshBalance(); } catch { /* renderAccount shows the retry action. */ }
      await refresh();
    }
  }

  function start(file, options, submit) {
    const settings = { sourceLanguage: options.source, targetLanguage: options.target, translate: options.translation === 'paid' };
    openQuote({
      title: '자막 생성 확인', name: file.name, durationMs: file.durationMs, action: '생성 시작',
      description: language(options.source) + (settings.translate ? ' → ' + language(options.target) + ' 번역 포함' : ' · 번역 안 함'),
      transfer: (settings.translate ? '오디오와 번역용 자막을' : '오디오를') +
        ' 자막라인 서버를 거쳐 OpenAI로 보냅니다. 영상 길이를 1분 단위로 올려 계산합니다.',
      submit: params => submit({ ...params, settings }),
    });
  }

  function startTranslation() {
    if (!resultJob) return;
    const jobId = resultJob.id;
    const updatedAt = resultJob.updatedAt;
    const targetLanguage = resultTarget;
    const id = requestId();
    openQuote({
      title: '자막 번역 확인', name: resultJob.name, sourceOwner: resultJob.settings?.accountId, durationMs: resultDuration, action: '번역 시작',
      description: language(targetLanguage) + '로 번역',
      transfer: '원문 자막을 자막라인 서버를 거쳐 OpenAI로 보냅니다. 마지막 자막 종료 시각을 1분 단위로 올려 계산합니다.',
      submit: params => translate({ ...params, jobId, updatedAt, requestId: id, targetLanguage }),
    });
  }

  function renderLanguages() {
    if (!languageField) return;
    const query = normalize($('timeLanguageQuery').value);
    const options = languageRows().filter(({ code, key }) =>
      (languageField.auto || code !== 'auto') && key.includes(query));
    // Exact codes such as "es" should appear before incidental text matches.
    const exact = query ? options.findIndex(item => item.code.toLowerCase() === query) : -1;
    if (exact > 0) options.unshift(...options.splice(exact, 1));
    const count = options.filter(item => item.code !== 'auto').length;
    text('timeLanguageCount', count ? count + '개 언어' : options.length ? '자동 감지' : '검색 결과가 없습니다.');
    const recent = query ? [] : languageField.recent;
    const rows = new Map();
    for (const { code, name, secondary } of options) {
      const row = document.createElement('button');
      row.type = 'button';
      row.dataset.language = code;
      row.setAttribute('aria-pressed', String(code === languageField.value));
      const label = document.createElement('span');
      label.textContent = name;
      const hint = document.createElement('small');
      hint.dir = 'auto';
      hint.textContent = secondary;
      row.append(label, hint);
      rows.set(code, row);
    }
    const ordered = [];
    if (recent.length) {
      if (rows.has('auto')) {
        ordered.push(rows.get('auto'));
        rows.delete('auto');
      }
      ordered.push(languageHeading('최근 사용'));
      for (const code of recent) {
        const row = rows.get(code);
        row.dataset.recent = 'true';
        ordered.push(row);
        rows.delete(code);
      }
      ordered.push(languageHeading('다른 언어'));
    }
    $('timeLanguageOptions').replaceChildren(...ordered, ...rows.values());
  }

  function languageHeading(label) {
    const heading = document.createElement('h3');
    heading.className = 'hint';
    heading.textContent = label;
    return heading;
  }

  function chooseLanguage(value, auto, select) {
    if (!present('language', auto ? '원본 언어 선택' : '번역 언어 선택')) return;
    const recent = recentLanguages(visibleJobs, ready() ? account.accountId : '', auto);
    languageField = { value, auto, select, recent, owner: account.accountId };
    $('timeLanguageQuery').value = '';
    renderLanguages();
    $('timeLanguageQuery').focus({ preventScroll: true });
  }

  function editDefaults(patch) {
    edited = { ...edited, ...patch };
    text('timeDefaultStatus', '기본값 저장을 누르면 새 영상부터 적용됩니다.');
    renderDefaults();
  }

  function ask(title, body, label, apply) {
    confirmation = { body, label, apply: async () => {
      await apply();
      close();
      await refresh();
    } };
    present('confirm', title);
  }

  async function resume(job) {
    if (!ready()) {
      message('작업을 시작한 Google 계정으로 로그인한 뒤 이어하기를 눌러 주세요.');
      return perform(login);
    }
    await perform(async () => {
      await nativeCall('resume', { jobId: job.id });
      await refresh();
      await refreshBalance();
    });
  }

  function cancel(job) {
    if (!ready()) {
      message('작업을 시작한 Google 계정으로 로그인한 뒤 취소해 주세요.');
      return perform(login);
    }
    ask('작업을 취소할까요?', job.name + ' 작업을 취소하면 이어할 수 없습니다. 예약한 시간은 처리 상태 확인 후 반영됩니다.',
      '작업 취소 확인', async () => {
        await nativeCall('timeCancel', { jobId: job.id });
        try { await refreshBalance(); } catch { /* Account status reports a stale balance. */ }
      });
  }

  dialog.addEventListener('cancel', event => { event.preventDefault(); back(); });
  $('timeClose').addEventListener('click', () => { if (!busy) close(); });
  $('timeReturn').addEventListener('click', back);
  $('timeConfirm').addEventListener('click', () => {
    if (!busy && !$('timeConfirm').disabled) dialogAction();
  });
  $('timeRetry').addEventListener('click', () => perform(refreshBalance));
  $('timeEntry').addEventListener('click', showPurchase);
  $('timeTopUp').addEventListener('click', showPurchase);
  $('timeLogin').addEventListener('click', () => perform(login));
  $('timeRefresh').addEventListener('click', () => perform(refreshBalance));
  $('timeLogout').addEventListener('click', () => perform(async () => {
    account = await nativeCall('timeLogout');
    balanceFailed = false;
    await refresh();
  }));
  $('timeDelete').addEventListener('click', () => perform(() => nativeCall('timeDelete')));
  $('timeCheckUpdate').addEventListener('click', () => perform(() => nativeCall('timeCheckUpdate')));
  $('timeClearKey').addEventListener('click', () => ask('저장된 키 삭제', '이 기기의 개인 API 키만 삭제합니다. 저장된 자막은 유지됩니다.',
    '키 삭제 확인', async () => {
      await nativeCall('clearKey');
      message('이 기기의 저장된 키를 삭제했습니다.');
    }));
  $('timeClearRelay').addEventListener('click', () => ask('테스트 연결 삭제', '이 기기의 이전 테스트 서버 주소와 접근 코드를 삭제합니다. 자막은 유지됩니다.',
    '연결 삭제 확인', async () => {
      await nativeCall('clearReviewRelay');
      message('이전 테스트 연결을 삭제했습니다.');
    }));
  $('timeClearModels').addEventListener('click', () => ask('이전 인식 모델을 삭제할까요?', '설치된 기기 인식 모델을 모두 삭제합니다. 이 버전에서는 다시 설치할 수 없습니다. 원본 영상과 자막은 그대로 남습니다.',
    '인식 모델 모두 삭제', async () => {
      await nativeCall('timeClearModels', { confirmed: true });
      message('이전 버전의 인식 모델을 삭제했습니다.');
    }));
  for (const [id, delta] of [['timeMinus', -STEP], ['timePlus', STEP]]) {
    $(id).addEventListener('click', () => {
      quantity = Math.min(MAX_CHARGE, Math.max(MIN_CHARGE, quantity + delta));
      renderDialog();
    });
  }
  $('timeLanguageQuery').addEventListener('input', renderLanguages);
  $('timeLanguageOptions').addEventListener('click', event => {
    const code = event.target.closest('[data-language]')?.dataset.language;
    if (!languageField || (!known(code) && !(languageField.auto && code === 'auto'))) return;
    languageField.select(code);
    close();
  });
  $('timeSource').addEventListener('click', () => chooseLanguage(draftChoices.source, true, source => changeDraft({ source })));
  $('timeTarget').addEventListener('click', () => chooseLanguage(draftChoices.target, false, target => changeDraft({ target })));
  $('timeTranslateDraft').addEventListener('change', event => changeDraft({ translation: event.target.checked ? 'paid' : 'none' }));
  $('timeDefaultSource').addEventListener('click', () => chooseLanguage(edited.sourceLanguage, true, sourceLanguage => editDefaults({ sourceLanguage })));
  $('timeDefaultTarget').addEventListener('click', () => chooseLanguage(edited.targetLanguage, false, targetLanguage => editDefaults({ targetLanguage })));
  $('timeDefaultTranslate').addEventListener('change', event => editDefaults({ translate: event.target.checked }));
  $('timeDefaultSave').addEventListener('click', () => perform(async () => {
    const settings = { ...edited };
    await nativeCall('setSettings', { settings });
    defaults = settings;
    text('timeDefaultStatus', JSON.stringify(defaults) === JSON.stringify(edited)
      ? '새 영상에 적용할 기본값을 저장했습니다.' : '저장 후 변경한 값이 있습니다.');
    await refresh();
  }));
  $('timeResultTarget').addEventListener('click', () => chooseLanguage(resultTarget, false, code => {
    resultTarget = code;
    picker('timeResultTarget', code);
  }));
  $('timeResultStart').addEventListener('click', startTranslation);

  return {
    update, draft, draftOptions, start, result, back, language, resume, cancel,
    owns: job => job.settings?.transcriptionEngine !== 'paid' || (ready() && job.settings.accountId === account.accountId),
    blocking: () => busy || Boolean(account.busy || account.pending) || dialog.open,
    setView: view => {
      $('timeEntry').hidden = view !== 'video' || account.configured === false;
      document.body.dataset.screen = view;
    },
  };
}
