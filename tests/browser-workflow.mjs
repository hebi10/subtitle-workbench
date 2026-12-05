// Run through /tests/browser-workflow.html on localhost, never against real API IO.
const results = [];
const output = document.querySelector('#workflowResults');
const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const $ = (selector) => document.querySelector(selector);
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const change = (element) => element.dispatchEvent(new Event('change', { bubbles: true }));
const resultOptions = () => [...$('#jobResultSelect').options].filter((option) => option.value);
const rowCount = () => document.querySelectorAll('#editorBody [data-cue-index]').length;
const translated = () => $('#editorBody [data-edit-field="translated"]');
const io = { mode: 'success', requests: 0, transcriptions: 0, writes: [], pending: 0, aborted: 0, terminated: 0, translationInputs: [] };

async function waitFor(predicate, description) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timeout: ${description}`);
    await delay(20);
  }
}

async function check(name, run) {
  try {
    await run();
    results.push({ name, passed: true });
  } catch (error) {
    results.push({ name, passed: false, error: error.message });
  }
}

function chooseResult(value) {
  $('#jobResultSelect').value = value;
  change($('#jobResultSelect'));
}

async function selectVideos(names) {
  const files = names.map((name) => new File(['fixture video'], name, { type: 'video/mp4' }));
  Object.defineProperty($('#videoFile'), 'files', { configurable: true, value: files });
  change($('#videoFile'));
  await waitFor(() => !$('#startButton').disabled, 'file metadata and ready state');
}

async function runBatch(names, mode = 'success') {
  io.mode = mode;
  await selectVideos(names);
  assert($('#generateCostStatus').textContent.includes('0:10'), 'preflight must show known source duration');
  if (names.length > 1) assert($('#generateCostStatus').textContent.includes('나머지 길이는 처리 시 확인'), 'batch estimate must not imply known total duration');
  $('#startButton').click();
  await waitFor(() => $('#cancelButton').disabled && !$('#videoFile').disabled, 'batch completion and lock release');
}

function assertDownloadName(name) {
  const links = [...document.querySelectorAll('#downloads a[download]')];
  assert(links.length > 0, 'download links are missing');
  assert(links.every((link) => link.download.includes(name)), `export filename must contain ${name}`);
}

try {
  assert(['localhost', '127.0.0.1', '[::1]'].includes(location.hostname), 'Fixture requires localhost');
  const realFetch = window.fetch.bind(window);
  const documentText = await (await realFetch('../index.html')).text();
  const markup = new DOMParser().parseFromString(documentText, 'text/html');
  document.body.append(document.importNode(markup.querySelector('.app-shell'), true));

  // Isolate credentials/settings so fixture execution never reads or rewrites saved user data.
  const memory = new Map();
  const storageAccess = { reads: 0, writes: 0 };
  // The separate workspace-storage Playwright suite exercises real IndexedDB in an isolated context.
  Object.defineProperty(window, 'indexedDB', { configurable: true, value: undefined });
  Object.defineProperty(window, 'localStorage', { configurable: true, value: {
    getItem: (key) => { storageAccess.reads += 1; return memory.get(key) ?? null; },
    setItem: (key, value) => { storageAccess.writes += 1; memory.set(key, String(value)); },
    removeItem: (key) => memory.delete(key),
  } });
  Object.defineProperty($('#videoPreview'), 'duration', { configurable: true, get: () => 10 });

  const { BrowserFfmpeg } = await import('../src/ffmpeg-pipeline.js');
  BrowserFfmpeg.prototype.load = async function () { this.loaded = true; };
  BrowserFfmpeg.prototype.writeInput = async function (file) {
    io.writes.push(file.name);
    io.fileName = file.name;
    return file.name;
  };
  BrowserFfmpeg.prototype.extractAudio = async () => 'fixture.mp3';
  BrowserFfmpeg.prototype.detectSilence = async () => [];
  BrowserFfmpeg.prototype.splitAudio = async function* ({ chunks }) {
    for (const chunk of chunks) {
      yield { ...chunk, startTime: chunk.extractStart, coreStartTime: chunk.start,
        coreEndTime: chunk.end, audioBlob: new Blob(['fixture audio'], { type: 'audio/mpeg' }),
        fileName: `fixture-${chunk.index}.mp3` };
    }
  };
  BrowserFfmpeg.prototype.cleanup = async function () { this.files.clear(); };
  BrowserFfmpeg.prototype.terminate = function () { this.loaded = false; io.terminated += 1; };

  window.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url, location.href);
    if (!url.pathname.endsWith('/audio/transcriptions') && !url.pathname.endsWith('/responses')) {
      return realFetch(input, init);
    }
    io.requests += 1;
    if (url.pathname.endsWith('/audio/transcriptions')) io.transcriptions += 1;
    if (io.mode === 'translation-failure' && url.pathname.endsWith('/responses')) {
      return Response.json({ error: { message: 'Fixture translation unauthorized' } }, { status: 401 });
    }
    if (io.mode === 'pending' || (io.mode === 'pending-translation' && url.pathname.endsWith('/responses'))) {
      io.pending += 1;
      return new Promise((resolve, reject) => {
        const abort = () => { io.aborted += 1; reject(new DOMException('Fixture cancelled', 'AbortError')); };
        if (init.signal?.aborted) abort();
        else init.signal?.addEventListener('abort', abort, { once: true });
      });
    }
    if (io.mode === 'fail-second' && io.fileName.includes('fails')) {
      return Response.json({ error: { message: 'Fixture unauthorized', type: 'authentication_error' } }, { status: 401 });
    }
    if (url.pathname.endsWith('/audio/transcriptions')) {
      if (io.mode === 'partial-translation' || (io.mode === 'resolved-partial' && io.fileName.includes('cue-partial'))) {
        return Response.json({ segments: Array.from({ length: 31 }, (_, i) => ({ start: i * 0.25, end: (i + 1) * 0.25, text: 'Line ' + i + '.' })) });
      }
      return Response.json({ text: 'Hello world', segments: [{ start: 0, end: 2, text: 'Hello world' }] });
    }
    const request = JSON.parse(init.body);
    const subtitles = JSON.parse(request.input).subtitles;
    io.translationInputs.push(subtitles.map(({ text }) => text));
    if (io.mode === 'partial-translation' && subtitles.some(({ text }) => text === 'Line 30.')) {
      return Response.json({ error: { message: 'Fixture denied' } }, { status: 401 });
    }
    return Response.json({ output_text: JSON.stringify({ translations: subtitles.map(({ id, text }) => ({
      id,
      translated: (io.mode === 'resolved-partial' && text === 'Line 30.') || io.mode === 'resolved-no-translations'
        ? '[번역 불가]' : '안녕하세요 세계',
    })) }) });
  };

  await import('../src/app.js');
  await check('empty player stays compact before media selection', async () => {
    assert($('#videoPreview').hidden, 'empty video must be hidden');
    assert($('#subtitlePanel').hidden, 'empty subtitle box must be hidden');
    assert($('#mediaEmptyState') && !$('#mediaEmptyState').hidden, 'compact media guidance must be visible');
  });
  const direct = $('input[name="connectionMode"][value="browser"]');
  direct.checked = true;
  change(direct);
  $('#apiKey').value = 'sk-fixture-no-network';
  $('#apiKey').dispatchEvent(new Event('input', { bubbles: true }));
  change($('#apiKey'));

  await check('import before media selection preserves subtitles and result when video is attached', async () => {
    const file = new File(['1\n00:00:01,000 --> 00:00:03,000\nFirst import\n'], 'before-media.srt', { type: 'text/plain' });
    Object.defineProperty($('#subtitleFile'), 'files', { configurable: true, value: [file] });
    change($('#subtitleFile'));
    await waitFor(() => resultOptions().length === 1 && !$('#subtitleFile').disabled, 'initial import');
    const id = $('#jobResultSelect').value;
    const original = translated().value;
    await selectVideos(['first-attachment.mp4']);
    assert($('#jobResultSelect').value === id && rowCount() === 1, 'media selection must preserve imported result');
    assert(translated().value === original, 'media selection must preserve imported text');
    assert($('#exportSubtitleCount').textContent === '1개', 'import must update export count');
  });

  await check('import from the generate screen starts without previously selected media', async () => {
    $('#tab-generate').click();
    await selectVideos(['unsubmitted.mp4']);
    assert($('#videoPreview').hasAttribute('src'), 'selected media must be ready before import');
    const before = resultOptions().length;
    const subtitle = new File(['1\n00:00:00,000 --> 00:00:02,000\nSeparate text\n'], 'separate.srt', { type: 'text/plain' });
    Object.defineProperty($('#subtitleFile'), 'files', { configurable: true, value: [subtitle] });
    change($('#subtitleFile'));
    await waitFor(() => resultOptions().length === before + 1 && !$('#subtitleFile').disabled, 'independent subtitle import');
    assert($('#tab-edit').getAttribute('aria-selected') === 'true', 'successful import must open the editor');
    assert($('#videoPreview').hidden && !$('#videoPreview').hasAttribute('src'), 'import must not inherit unsubmitted media');
    assert($('#startButton').disabled, 'unsubmitted media must not remain queued for generation');
    assert(rowCount() === 1, 'imported cue must remain editable');
  });

  let firstId;
  let secondId;
  await check('two-file batch retains both selectable results and exports the selected filename', async () => {
    const before = resultOptions().length;
    await runBatch(['first.mp4', 'second.mp4']);
    const options = resultOptions();
    assert(options.length === before + 2, `Expected two new results, found ${options.length - before}`);
    firstId = options.find((option) => option.textContent.includes('first.mp4'))?.value;
    secondId = options.find((option) => option.textContent.includes('second.mp4'))?.value;
    assert(firstId && secondId && firstId !== secondId, 'result identities must be unique');
    chooseResult(firstId);
    translated().value = '수정한 첫 번째 자막';
    change(translated());
    assertDownloadName('first');
  });

  await check('split undo redo and per-result history restoration', async () => {
    assert(firstId && secondId, 'batch results required');
    chooseResult(firstId);
    const before = rowCount();
    $('#editorBody [data-editor-action="split"]').click();
    assert(rowCount() === before + 1, 'split must add one row');
    assert(!$('#undoEdit').disabled, 'undo must be enabled');
    $('#undoEdit').click();
    assert(rowCount() === before, 'undo must restore row count');
    assert(translated().value === '수정한 첫 번째 자막', 'undo must restore edited text');
    $('#redoEdit').click();
    assert(rowCount() === before + 1, 'redo must restore split');
    chooseResult(secondId);
    assert($('#undoEdit').disabled, 'second result must have independent history');
    chooseResult(firstId);
    assert(rowCount() === before + 1 && !$('#undoEdit').disabled, 'first result history must survive switching');
    $('#undoEdit').click();
    assert(translated().value === '수정한 첫 번째 자막', 'restored history undo must work');
    assert($('#editHistoryStatus').textContent.length > 0, 'history status must be visible');
  });

  await check('secondary cue actions expand and remain usable after a timing edit', async () => {
    chooseResult(firstId);
    document.querySelector('[data-tab-target="edit"]').click();
    assert(!$('#videoPreview').hidden, 'selected media must show its player');
    assert($('#mediaEmptyState').hidden, 'media guidance must collapse after selection');
    const row = $('#editorBody [data-cue-index]');
    assert(row.querySelector('.cue-actions').querySelectorAll('button').length === 2, 'only two primary actions should be shown per cue');
    const details = row.querySelector('details.cue-more');
    assert(details && !details.open, 'secondary actions must start collapsed');
    details.querySelector('summary').click();
    assert(details.open, 'secondary actions must expand');
    const before = Number(row.querySelector('[data-time-field="start"]').value);
    details.querySelector('[data-shift-delta="0.5"]').click();
    assert(Number($('#editorBody [data-time-field="start"]').value) === before + 0.5, 'expanded timing action must work');
    assert($('#editorBody details.cue-more').open, 'secondary actions must stay open after editing');
    $('#undoEdit').click();
  });

  await check('permanent 401 on batch second file preserves completed result and releases locks', async () => {
    const before = resultOptions().length;
    await runBatch(['survives.mp4', 'fails.mp4'], 'fail-second');
    assert(resultOptions().length === before + 1, 'completed first result must remain after second failure');
    assert($('#runPanel').dataset.runState === 'failed', '401 must mark run failed');
    assert($('#statusBadge').dataset.state === 'failed', 'failure must have a textual and semantic state');
    assert(!$('#errorBox').hidden && $('#errorBox').getAttribute('role') === 'alert', 'failed request must announce an alert');
    assert($('#errorBox').textContent.includes('API 키가 거부되었습니다'), '401 must show actionable guidance');
    assert(!$('#jobResultSelect').disabled && !$('#startButton').disabled, 'failure must release controls');
    const survived = resultOptions().find((option) => option.textContent.includes('survives.mp4'));
    assert(survived, 'successful first result missing');
    chooseResult(survived.value);
    assertDownloadName('survives');
  });

  await check('cancel aborts pending request and never starts the next batch task', async () => {
    const before = resultOptions().length;
    io.mode = 'pending';
    const writeStart = io.writes.length;
    await selectVideos(['cancel-current.mp4', 'cancel-never-start.mp4']);
    $('#startButton').click();
    await waitFor(() => io.pending > 0, 'pending API request');
    $('#cancelButton').click();
    assert($('#progressText').textContent === '중단 요청됨', 'cancellation request should be visible immediately');
    await waitFor(() => $('#cancelButton').disabled && !$('#videoFile').disabled, 'cancellation lock release');
    assert($('#statusBadge').dataset.state === 'cancelled' && $('#statusBadge').textContent === '중단', 'cancelled status must remain explicit');
    assert($('#errorBox').hidden, 'normal cancellation must not be represented as a failure alert');
    const requests = io.requests;
    await delay(150);
    assert(io.aborted > 0 && io.terminated > 0, 'cancel must abort request and terminate FFmpeg');
    assert(io.requests === requests, 'no request may start after cancellation');
    assert(io.writes.slice(writeStart).join(',') === 'cancel-current.mp4', 'next batch file must never start');
    assert(resultOptions().length === before, 'cancelled partial output must not be saved');
    assert($('#runPanel').dataset.runState === 'cancelled', 'run must show cancellation');
  });

  await check('imported subtitle is selectable editable and exports its own filename', async () => {
    chooseResult(firstId);
    assert(!$('#videoPreview').hidden && $('#fileMeta').textContent.includes('first.mp4'), 'prior result must have its own media');
    const before = resultOptions().length;
    const subtitle = new File(['1\n00:00:00,000 --> 00:00:02,000\nImported text\n'], 'imported.srt', { type: 'text/plain' });
    Object.defineProperty($('#subtitleFile'), 'files', { configurable: true, value: [subtitle] });
    change($('#subtitleFile'));
    await waitFor(() => resultOptions().length === before + 1 && !$('#subtitleFile').disabled, 'subtitle import');
    const imported = resultOptions().find((option) => option.textContent.includes('imported.srt'));
    assert(imported, 'imported result missing');
    assert($('#videoPreview').hidden && !$('#videoPreview').hasAttribute('src'), 'import must not inherit prior result media');
    translated().value = '가져온 자막 수정';
    change(translated());
    assertDownloadName('imported');
    chooseResult(firstId);
    assert(!$('#videoPreview').hidden && $('#fileMeta').textContent.includes('first.mp4'), 'prior result must retain its original media');
    chooseResult(imported.value);
    assert($('#videoPreview').hidden, 'import must remain detached after switching results');
    assert(translated().value === '가져온 자막 수정', 'imported edit must survive switching');

    const media = new File(['fixture video'], 'explicit-attachment.mp4', { type: 'video/mp4' });
    Object.defineProperty($('#attachMediaFile'), 'files', { configurable: true, value: [media] });
    change($('#attachMediaFile'));
    await waitFor(() => !$('#attachMediaFile').disabled, 'explicit media attachment');
    assert(!$('#videoPreview').hidden && $('#fileMeta').textContent.includes(media.name), 'explicit attachment must update the imported result');
    assert(translated().value === '가져온 자막 수정', 'attaching media must preserve subtitle edits');
    chooseResult(firstId);
    assert($('#fileMeta').textContent.includes('first.mp4'), 'explicit attachment must not replace prior result media');
    chooseResult(imported.value);
    assert($('#fileMeta').textContent.includes(media.name), 'explicit attachment must survive switching results');
  });
  await check('translation failure preserves original and retry does not transcribe again', async () => {
    const before = resultOptions().length;
    await runBatch(['recover.mp4'], 'translation-failure');
    assert(resultOptions().length === before + 1, 'completed transcription must be retained');
    assertDownloadName('recover');
    assert(!$('#translationRecovery').hidden, 'translation retry guidance must be visible');
    assert($('#runPanel').dataset.runState === 'partial', 'preserved originals must report translation incomplete');
    assert(/완료 0개 · 번역 미완료 1개 · 실패 0개/.test($('#batchSummary').textContent), 'recoverable provider error must count as incomplete');
    assert(/번역 완료 0개 · 남은 자막 1개/.test($('#translationRecoveryText').textContent), 'recovery must report the count when no translations succeeded');
    const id = $('#jobResultSelect').value;
    const transcriptions = io.transcriptions;
    io.mode = 'success';
    $('#retryTranslationButton').click();
    await waitFor(() => $('#cancelButton').disabled, 'translation retry completion');
    assert(io.transcriptions === transcriptions, 'retry must not repeat transcription');
    assert($('#jobResultSelect').value === id && resultOptions().length === before + 1, 'retry must update the same result');
    assert($('#translationRecovery').hidden && translated().value === '안녕하세요 세계', 'retry must finish translation');
    assert($('#exportSubtitleCount').textContent === `${rowCount()}개`, 'export count must match edited cues');
  });
  await check('completed translation batches survive failure and retry skips their paid requests', async () => {
    const before = io.translationInputs.length;
    await runBatch(['partial-translation.mp4'], 'partial-translation');
    assert(!$('#translationRecovery').hidden, 'partial translation must remain recoverable');
    assert(translated().value === '안녕하세요 세계', 'first completed batch must be visible after failure');
    assert(io.translationInputs[before].length === 30, 'fixture must exercise a whole completed batch');
    const transcriptions = io.transcriptions;
    io.mode = 'success';
    $('#retryTranslationButton').click();
    await waitFor(() => $('#cancelButton').disabled, 'partial retry completion');
    assert(io.transcriptions === transcriptions, 'transcription must not repeat');
    assert(io.translationInputs.slice(before).map(batch => batch.length).join(',') === '30,1,1', 'only the remaining line may be retried');
    assert(io.translationInputs.at(-1)[0] === 'Line 30.', 'retry must target the failed line');
    assert($('#translationRecovery').hidden, 'recovery must finish after remaining line');
  });

  await check('returned cue failures remain incomplete on first generation and retry only unresolved cues', async () => {
    const before = resultOptions().length;
    await runBatch(['cue-partial.mp4'], 'resolved-partial');
    assert($('#runPanel').dataset.runState === 'partial', 'a provider response with failed cue IDs must not mark the run complete');
    assert($('[data-step="translate"]').dataset.status !== 'done' && $('[data-step="done"]').dataset.status !== 'done', 'failed cues must leave the translation and completion steps unfinished');
    assert(/완료 0개 · 번역 미완료 1개 · 실패 0개/.test($('#batchSummary').textContent), 'the partial result must not count as a completed file');
    assert(/번역 완료 30개 · 남은 자막 1개/.test($('#translationRecoveryText').textContent), 'the recovery panel must announce completed and remaining cue counts');
    assert(translated().value === '안녕하세요 세계', 'successful sibling cues must be preserved');
    translated().value = '직접 수정한 기존 번역';
    change(translated());
    const transcriptions = io.transcriptions;
    const inputs = io.translationInputs.length;
    io.mode = 'success';
    $('#retryTranslationButton').click();
    await waitFor(() => $('#cancelButton').disabled, 'resolved cue retry completion');
    assert(io.transcriptions === transcriptions && resultOptions().length === before + 1, 'retry must update only the current saved result and skip transcription');
    assert(io.translationInputs.slice(inputs).flat().join(',') === 'Line 30.', 'retry must only submit the unresolved cue');
    assert($('#translationRecovery').hidden && $('#runPanel').dataset.runState === 'done', 'successful recovery must mark translation complete');
    assert(translated().value === '직접 수정한 기존 번역', 'retry must preserve existing edited translation');
    assert(/완료 1개 · 번역 미완료 0개/.test($('#batchSummary').textContent), 'successful retry must update the current batch result');
  });

  await check('batch counts incomplete translation alongside completed files and retains its next action', async () => {
    await runBatch(['batch-first.mp4', 'batch-cue-partial.mp4', 'batch-last.mp4'], 'resolved-partial');
    assert(/완료 2개 · 번역 미완료 1개 · 실패 0개 · 미처리 0개/.test($('#batchSummary').textContent), 'batch must classify each actual outcome');
    assert($('#runPanel').dataset.runState === 'partial' && $('[data-step="done"]').dataset.status !== 'done', 'batch with incomplete translation must retain an incomplete run state');
    const partial = resultOptions().find((option) => option.textContent.includes('batch-cue-partial.mp4'));
    assert(partial?.textContent.includes('번역 미완료'), 'the partial file must be identifiable among completed results');
    chooseResult(partial.value);
    assert($('#runPanel').dataset.runState === 'partial' && !$('#retryTranslationButton').disabled && !$('#translationRecovery').hidden, 'selecting the stored file must show incomplete state and enable recovery');
    chooseResult(firstId);
    assert($('#runPanel').dataset.runState === 'done' && $('[data-step="translate"]').dataset.status !== 'failed', 'selecting an already-completed file must clear the previous failed stage');
  });

  await check('zero successful translations stay incomplete and translation-off generation succeeds', async () => {
    await runBatch(['all-cues-untranslated.mp4'], 'resolved-no-translations');
    assert($('#runPanel').dataset.runState === 'partial' && /번역 완료 0개 · 남은 자막 1개/.test($('#translationRecoveryText').textContent), 'a completed API request is insufficient when all cue translations fail');
    const inputs = io.translationInputs.length;
    $('#translationEnabled').checked = false;
    change($('#translationEnabled'));
    await runBatch(['original-only.mp4']);
    assert($('#runPanel').dataset.runState === 'done' && $('#translationRecovery').hidden, 'original-only generation must report completion');
    assert(io.translationInputs.length === inputs, 'translation-off generation must not call the translator');
    $('#translationEnabled').checked = true;
    change($('#translationEnabled'));
  });

  await check('cancelling translation retains downloadable original', async () => {
    const before = resultOptions().length;
    const pending = io.pending;
    io.mode = 'pending-translation';
    await selectVideos(['cancel-translation.mp4']);
    $('#startButton').click();
    await waitFor(() => io.pending > pending, 'pending translation');
    $('#cancelButton').click();
    await waitFor(() => $('#cancelButton').disabled, 'translation cancelled');
    assert(resultOptions().length === before + 1, 'original must survive cancellation');
    assertDownloadName('cancel-translation');
    assert(!$('#translationRecovery').hidden, 'cancelled translation must be retryable');
    assert(/완료 0개 · 번역 미완료 1개 · 실패 0개 · 미처리 0개/.test($('#batchSummary').textContent), 'cancelled translation with saved originals must count as incomplete');
  });
  await check('media attachment preserves edits and association across results', async () => {
    chooseResult(firstId);
    const text = translated().value;
    const count = rowCount();
    const media = new File(['media'], 'attached.mp4', { type: 'video/mp4' });
    Object.defineProperty($('#attachMediaFile'), 'files', { configurable: true, value: [media] });
    change($('#attachMediaFile'));
    await waitFor(() => !$('#attachMediaFile').disabled, 'attachment completion');
    chooseResult(secondId);
    chooseResult(firstId);
    assert(translated().value === text && rowCount() === count, 'attachment must preserve edited cues');
    assert($('#fileMeta').textContent.includes('attached.mp4'), 'media association must survive switching');
  });
  await check('tabs expose selection and keyboard navigation', async () => {
    const generate = $('[data-tab-target="generate"]');
    generate.click();
    generate.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    assert($('[data-tab-target="edit"]').getAttribute('aria-selected') === 'true', 'arrow key must select next tab');
    assert(generate.getAttribute('aria-selected') === 'false', 'inactive tab must be unselected');
  });
  await check('export language belongs to the result and warning filter uses custom thresholds', async () => {
    $('#targetLanguage').value = 'en';
    change($('#targetLanguage'));
    await runBatch(['english.mp4']);
    assert($('#downloads a').download.endsWith('.en.srt'), 'English result must export en filename');
    $('#targetLanguage').value = 'ja';
    change($('#targetLanguage'));
    chooseResult(firstId);
    const english = resultOptions().find((option) => option.textContent.includes('english.mp4'));
    chooseResult(english.value);
    assert($('#downloads a').download.endsWith('.en.srt'), 'changing settings must not rename past results');
    $('#maxSubtitleChars').value = '2';
    $('#maxSubtitleChars').dispatchEvent(new Event('input', { bubbles: true }));
    $('#editorStatusFilter').value = 'warning';
    change($('#editorStatusFilter'));
    assert(rowCount() > 0, 'custom length warnings must be included in warning filter');
    $('#maxSubtitleChars').value = '1000';
    $('#maxSubtitleSeconds').value = '1000';
    $('#maxSubtitleCps').value = '1000';
    $('#maxSubtitleChars').dispatchEvent(new Event('input', { bubbles: true }));
    assert(rowCount() === 0, 'warning filter must exclude cues within the custom limits');
    assert($('#overallProgress').getAttribute('aria-valuenow') === '100', 'progress must announce completed value');
  });
  await check('API and connection workflows never read or write persistent storage', async () => {
    assert(storageAccess.reads === 0 && storageAccess.writes === 0, 'credentials and connection settings must remain in memory');
    window.dispatchEvent(new Event('pagehide'));
    assert($('#apiKey').value === '', 'leaving the page must clear its key field');
  });
} catch (error) {
  results.push({ name: 'fixture setup', passed: false, error: error.message });
} finally {
  const report = { passed: results.filter((item) => item.passed).length,
    failed: results.filter((item) => !item.passed).length,
    mockIO: 'FFmpeg and transcription/translation API are deterministic fakes; no real model or media processing.', results };
  output.textContent = JSON.stringify(report, null, 2);
  window.__workflowDone = true;
}
