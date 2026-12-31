import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdir, readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { recentLanguages, requiredMinutes, subtitleDuration, topUpPreview } from '../web/time-account.js';
import { TIME_LANGUAGES } from '../web/time-languages.js';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const require = createRequire(import.meta.url);
const enabled = Boolean(process.env.PLAYWRIGHT_MODULE);
const output = join(root, 'output/editorial-2-2b');
const routes = {
  '/': 'android/web/index.html',
  '/app.js': 'android/web/app.js',
  '/time-account.js': 'android/web/time-account.js',
  '/time-languages.js': 'android/web/time-languages.js',
  '/styles.css': 'android/web/styles.css',
  '/editorial-mark-white.png': 'android/web/editorial-mark-white.png',
  '/shared/core.js': 'src/core.js',
  '/shared/subtitle-editor.js': 'src/subtitle-editor.js',
  '/shared/edit-history.js': 'src/edit-history.js',
  '/shared/subtitle-player.js': 'src/subtitle-player.js',
};

async function withMock(action) {
  const server = createServer(async (request, response) => {
    const path = routes[new URL(request.url, 'http://localhost').pathname];
    if (!path) { response.writeHead(404).end(); return; }
    try {
      const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' }[extname(path)];
      response.setHeader('Content-Type', mime + (mime === 'image/png' ? '' : '; charset=utf-8'));
      response.end(await readFile(join(root, path)));
    } catch { response.writeHead(500).end(); }
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  let browser;
  try {
    const { chromium } = require(process.env.PLAYWRIGHT_MODULE);
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'light', locale: 'ko-KR' });
    const page = await context.newPage();
    page.setDefaultTimeout(18000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript({ path: join(root, 'android/web/mock-bridge.js') });
    await page.goto('http://127.0.0.1:' + server.address().port + '/');
    await page.waitForFunction(() => window.mockNative?.calls.some(c => c.method === 'status') && document.querySelectorAll('#jobList .job').length === 2);
    await action(page);
    assert.deepEqual(errors, [], 'no JavaScript exceptions');
    await context.close();
  } finally {
    await browser?.close();
    await new Promise(done => server.close(done));
  }
}

const ids = (page) => page.locator('#jobList .job').evaluateAll(nodes => nodes.map(n => n.dataset.jobId));

test('UI-10-C2 keeps the JobStore and Native Bridge intact while adding local browsing', async () => {
  const [html, js, css] = await Promise.all([
    readFile(join(root, 'android/web/index.html'), 'utf8'),
    readFile(join(root, 'android/web/app.js'), 'utf8'),
    readFile(join(root, 'android/web/styles.css'), 'utf8'),
  ]);
  for (const id of ['jobsBrowse', 'jobsSearch', 'jobsQuickFilters', 'jobsSort', 'jobsMatchCount']) {
    assert.equal((html.match(new RegExp('id="' + id + '"', 'g')) || []).length, 1, id);
  }
  assert.match(html, /<details id="jobsBrowse"/);
  assert.match(html, /<option value="newest">최신순 \(생성일\)/);
  assert.match(html, /<option value="oldest">오래된순 \(생성일\)/);
  assert.match(js, /function filteredJobsForList\(\)/);
  assert.match(js, /function jobFilterState\(job\)/);
  assert.match(js, /Number\(job\.createdAt\)/);
  assert.match(js, /jobsMatchCount = matches\.length/);
  assert.match(js, /matches\.slice\(jobsPage \* JOBS_PAGE_SIZE/);
  assert.match(js, /JOBS_PAGE_SIZE = 4/);
  assert.match(js, /prioritizeJobAction\(actions, job, ready\)/);
  assert.match(js, /nativeCall\('deleteJob'/);
  assert.match(js, /nativeCall\('resume'/);
  assert.match(js, /nativeCall\('pause'/);
  assert.match(css, /#jobsView \.jobs-browse-fields/);
  const shadows = [...css.slice(css.lastIndexOf('UI-10-C2')).matchAll(/box-shadow:\s*([^;]+);/g)].map(match => match[1].trim());
  assert.ok(shadows.every(value => value === 'none'), 'C2 controls must not add shadows');
});

test('UI-10-C2 search, six states, creation order, missing dates, pagination and native refresh', { skip: !enabled }, async () => {
  await withMock(async page => {
    assert.equal(await page.locator('#jobsBrowse').evaluate(n => n.open), false);
    assert.equal(await page.locator('#jobsMatchCount').isHidden(), true);
    assert.equal(await page.locator('.jobs-pagination').isVisible(), false);
    assert.equal(await page.locator('[data-job-filter="ready"]').isVisible(), false);
    assert.equal(await page.locator('[data-job-filter="paused"] .filter-count').textContent(), '1');
    assert.equal(await page.locator('[data-job-id="complete-1"] .job-meta-text').textContent(), '자막 27개 · 02:30:00');
    assert.deepEqual(await ids(page), ['partial-1', 'complete-1']);
    assert.match(await page.locator('#jobsSummary').textContent(), /전체 2개/);
    await page.locator('#jobsBrowse > summary').click();

    await page.evaluate(() => {
      const paused = window.mockNative.jobs.find(j => j.id === 'partial-1');
      const completed = window.mockNative.jobs.find(j => j.id === 'complete-1');
      const time = n => 1700000000000 + n * 1000;
      window.mockNative.jobs = [
        { ...completed, id: 'complete-old', name: 'Alpha Old.mp4', createdAt: time(1) },
        { ...paused, id: 'queued-c2', name: 'Beta Waiting.mp4', createdAt: time(2), status: 'queued', stage: 'queued' },
        { ...paused, id: 'running-c2', name: 'Gamma Working.mp4', createdAt: time(3), status: 'running', stage: 'transcribing' },
        { ...paused, id: 'ready-c2', name: 'Delta 준비.mp4', createdAt: time(4), status: 'paused', stage: 'ready', completedChunks: 0 },
        { ...paused, id: 'paused-c2', name: 'Epsilon Pause.mp4', createdAt: time(5), status: 'paused', stage: 'transcribing' },
        { ...paused, id: 'error-c2', name: 'Zeta Error.mp4', createdAt: time(6), status: 'error', stage: 'transcribing', error: '재시도 가능' },
        { ...completed, id: 'complete-new', name: 'Alpha New.mp4', createdAt: time(7) },
        { ...completed, id: 'complete-legacy', name: 'Unknown date.mp4' },
      ];
      window.nativeEvent({ type: 'status' });
    });
    await page.waitForFunction(() => document.querySelector('#jobsSummary')?.textContent.includes('전체 8개'));
    assert.deepEqual(await ids(page), ['queued-c2', 'running-c2', 'ready-c2', 'paused-c2']);
    assert.match(await page.locator('#jobsPageInfo').textContent(), /1 \/ 2 · 8개/);
    assert.equal(await page.locator('.jobs-pagination').isVisible(), true);
    assert.equal(await page.locator('[data-job-filter="active"] .filter-count').textContent(), '2');
    assert.equal(await page.locator('[data-job-filter="paused"] .filter-count').textContent(), '1');

    await page.locator('#jobsSearch').fill('aLpHa');
    assert.deepEqual(await ids(page), ['complete-old', 'complete-new']);
    assert.match(await page.locator('#jobsMatchCount').textContent(), /일치하는 작업 2개 \/ 전체 8개/);
    assert.equal(await page.locator('[data-job-filter="active"] .filter-count').textContent(), '0');
    assert.equal(await page.locator('[data-job-filter="completed"] .filter-count').textContent(), '2');
    assert.equal(await page.locator('.jobs-pagination').isVisible(), false);
    await page.locator('[data-job-filter="active"]').click();
    assert.deepEqual(await ids(page), []);
    assert.match(await page.locator('#jobList .empty').textContent(), /일치하는 작업이 없습니다/);
    assert.equal(await page.locator('#nextJobs').isDisabled(), true);
    assert.match(await page.locator('#jobsSummary').textContent(), /전체 8개/);

    await page.locator('#jobsSearch').fill('');
    assert.deepEqual(await ids(page), ['queued-c2', 'running-c2']);
    for (const [state, expected] of [
      ['ready', 'ready-c2'], ['paused', 'paused-c2'], ['error', 'error-c2'],
    ]) {
      await page.locator('[data-job-filter="' + state + '"]').click();
      assert.deepEqual(await ids(page), [expected], state);
    }
    await page.locator('[data-job-filter="completed"]').click();
    assert.deepEqual(await ids(page), ['complete-old', 'complete-new', 'complete-legacy']);
    await page.locator('[data-job-filter="all"]').click();
    await page.locator('#jobsSort').selectOption('newest');
    assert.deepEqual(await ids(page), ['complete-new', 'error-c2', 'paused-c2', 'ready-c2']);
    await page.locator('#nextJobs').click();
    assert.deepEqual(await ids(page), ['running-c2', 'queued-c2', 'complete-old', 'complete-legacy'],
      'missing creation date sorts last');
    await page.locator('#jobsSort').selectOption('oldest');
    assert.deepEqual(await ids(page), ['complete-old', 'queued-c2', 'running-c2', 'ready-c2'],
      'changing sort resets to first page');
    await page.locator('#jobsSort').selectOption('priority');
    assert.deepEqual(await ids(page), ['queued-c2', 'running-c2', 'ready-c2', 'paused-c2']);
    assert.deepEqual(await page.evaluate(() => window.mockNative.jobs.map(j => j.id)), [
      'complete-old', 'queued-c2', 'running-c2', 'ready-c2', 'paused-c2', 'error-c2', 'complete-new', 'complete-legacy',
    ], 'UI order must not mutate Native JobStore input');

    await page.locator('[data-job-filter="completed"]').click();
    await page.locator('#jobsSort').selectOption('newest');
    const card = page.locator('#jobList .job[data-job-id="complete-new"]');
    await card.locator('.job-more > summary').click();
    await card.getByRole('button', { name: '기록 삭제' }).click();
    assert.match(await card.locator('.delete-warning').textContent(), /원본 영상은 삭제하지 않습니다/);
    await card.getByRole('button', { name: '취소', exact: true }).click();
    assert.equal(await page.evaluate(() => window.mockNative.jobs.length), 8, 'cancel must not delete');
    await page.locator('#jobList .job[data-job-id="complete-new"]').getByRole('button', { name: '기록 삭제' }).click();
    await page.locator('#jobList .job[data-job-id="complete-new"]').getByRole('button', { name: '삭제 확인' }).click();
    await page.waitForFunction(() => window.mockNative.jobs.length === 7 && document.querySelector('#jobsMatchCount')?.textContent.includes('작업 2개'));
    assert.deepEqual(await ids(page), ['complete-old', 'complete-legacy']);
    assert.equal(await page.evaluate(() => window.mockNative.calls.some(c => c.method === 'deleteJob' && c.params.jobId === 'complete-new')), true);

    await page.locator('#jobsSearch').fill('not-existing-file');
    assert.equal(await page.locator('#jobList .job').count(), 0);
    assert.match(await page.locator('#jobsPageInfo').textContent(), /1 \/ 1 · 0개/);
    await page.locator('#jobsSearch').fill('');
    await page.locator('[data-job-filter="all"]').click();
    await page.locator('#jobsSort').selectOption('priority');
    assert.match(await page.locator('#jobsPageInfo').textContent(), /1 \/ 2 · 7개/);

    await page.evaluate(() => {
      window.mockNative.jobs.find(j => j.id === 'running-c2').status = 'completed';
      window.nativeEvent({ type: 'status' });
    });
    await page.waitForFunction(() => document.querySelector('#jobsSummary')?.textContent.includes('완료 3'));
    assert.deepEqual(await ids(page), ['queued-c2', 'ready-c2', 'paused-c2', 'error-c2']);
    assert.equal(await page.locator('#jobsSort').inputValue(), 'priority');
    assert.equal(await page.locator('#jobsQuickFilters [aria-pressed="true"]').getAttribute('data-job-filter'), 'all');

    await mkdir(output, { recursive: true });
    for (const width of [320, 390, 800]) {
      for (const theme of ['light', 'dark']) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme: theme });
        const layout = await page.evaluate(() => ({
          viewport: innerWidth,
          pageWidth: document.documentElement.scrollWidth,
          sizes: [...document.querySelectorAll('#jobsBrowse input, #jobsBrowse select')].map(n => n.getBoundingClientRect().height),
          toolbarOpen: document.querySelector('#jobsBrowse').open,
        }));
        assert.ok(layout.pageWidth <= layout.viewport + 1, width + '/' + theme + ' horizontal overflow');
        assert.ok(layout.sizes.every(height => height >= 48), width + '/' + theme + ' touch target');
        assert.equal(layout.toolbarOpen, true);
        if (width === 390) await page.screenshot({ path: join(output, 'ui10c2-browse-' + theme + '.png'), fullPage: true });
      }
    }
    assert.equal(await page.evaluate(() => window.mockNative.calls.some(c => ['resume', 'pause'].includes(c.method))), false,
      'search/filter/sort must not start or pause an actual job');
  });
});

test('SW-038 bills whole minutes per source, using the last subtitle end even for unordered cues', () => {
  assert.deepEqual([1, 59_999, 60_000, 60_001, 750_000, 10_800_000].map(requiredMinutes), [1, 1, 1, 2, 13, 180]);
  assert.deepEqual([0, -1, 10_800_001, Infinity, NaN, null].map(requiredMinutes), Array(6).fill(null));
  assert.equal(requiredMinutes(subtitleDuration([{ end: 120 }, { end: 3 }])), 2);
  assert.equal(requiredMinutes(subtitleDuration([{ end: 120.001 }])), 3);
  assert.equal(requiredMinutes(subtitleDuration([])), null);
});

test('SW-038 language picker contains the same unique codes used by Android and the server', async () => {
  const codes = JSON.parse(await readFile(join(root, 'server/subtitle-time/languages.json'), 'utf8'));
  assert.deepEqual(Object.keys(TIME_LANGUAGES).sort(), codes.sort());
  assert.ok(Object.values(TIME_LANGUAGES).every(label => label.trim()));
  for (const code of ['ko', 'ja', 'ar', 'zh-Hant']) assert.ok(TIME_LANGUAGES[code]);
});

test('SW-038 recent languages use distinct completed jobs for this account and direction', () => {
  const job = (createdAt, sourceLanguage, targetLanguage, extra = {}) => ({
    createdAt, status: 'completed', settings: { transcriptionEngine: 'paid', accountId: 'me', kind: 'file',
      sourceLanguage, targetLanguage, translate: true, ...extra },
  });
  const jobs = [
    job(1, 'de', 'fr'), job(4, 'yue', 'ko'), job(2, 'en', 'es'), job(3, 'ja', 'ar'),
    job(5, 'ja', 'ko'), job(6, 'auto', 'zh-Hant'), job(7, 'es', 'ja', { kind: 'text' }),
    job(8, 'auto', 'fr', { translate: false }), job(9, 'fr', 'en', { accountId: 'someone-else' }),
    job(10, 'bad', 'auto'), { ...job(11, 'fr', 'en'), status: 'error' },
    job(12, 'fr', 'en', { transcriptionEngine: 'local' }),
  ];
  assert.deepEqual(recentLanguages(jobs, 'me', true), ['ja', 'yue', 'en']);
  assert.deepEqual(recentLanguages(jobs, 'me', false), ['ja', 'zh-Hant', 'ko']);
  assert.deepEqual(recentLanguages(jobs, '', false), []);
  assert.equal(jobs[0].createdAt, 1);
});

test('SW-038 top-ups show only the time left after the refund offset', () => {
  assert.deepEqual(topUpPreview(5, 0, 30), { balance: 35, applied: 0, remaining: 0 });
  assert.deepEqual(topUpPreview(0, 1, 30), { balance: 29, applied: 1, remaining: 0 });
  assert.deepEqual(topUpPreview(0, 30, 30), { balance: 0, applied: 30, remaining: 0 });
  assert.deepEqual(topUpPreview(0, 36, 30), { balance: 0, applied: 30, remaining: 6 });
  for (const args of [[0, null, 30], [5, 1, 30], [null, 0, 30], [0, -1, 30], [0, 1.5, 30], [0, 0, 25]]) {
    assert.equal(topUpPreview(...args), null);
  }
});

async function paidPage(page) {
  await page.evaluate(() => sessionStorage.setItem('mockNative.paidEnabled', 'true'));
  await page.reload();
  await page.waitForFunction(() => document.body.classList.contains('time-enabled')
    && document.querySelector('#jobList .job'));
}

const calls = (page, method) => page.evaluate(method => window.mockNative.calls.filter(call => call.method === method), method);
const readyButton = (page, id, label) => page.waitForFunction(({ id, label }) => {
  const node = document.getElementById(id);
  return !node.disabled && node.getBoundingClientRect().height >= 48 && node.textContent.includes(label);
}, { id, label });

test('SW-038 language search keeps each recent choice once and clears history on logout', { skip: !enabled }, async () => {
  await withMock(async page => {
    await paidPage(page);
    await page.evaluate(() => {
      window.mockNative.jobs[0].settings = {
        transcriptionEngine: 'paid', accountId: 'fixture-owner', kind: 'file',
        sourceLanguage: 'ja', targetLanguage: 'es', translate: true,
      };
    });
    await page.locator('#navSettings').click();
    await page.locator('#timeLogin').click();
    await readyButton(page, 'timeRefresh', '새로고침');
    await page.locator('#timeDefaults > summary').click();
    await page.emulateMedia({ colorScheme: 'dark' });
    const options = page.locator('#timeLanguageOptions');
    await page.locator('#timeDefaultSource').click();
    assert.equal(await page.locator('#timeLanguageCount').innerText(), Object.keys(TIME_LANGUAGES).length + '개 언어');
    assert.equal(await options.locator('button').first().getAttribute('data-language'), 'auto');
    assert.equal(await options.locator('[data-recent]').getAttribute('data-language'), 'ja');
    assert.equal(await options.locator('[data-language="ja"]').count(), 1);
    await page.screenshot({ path: join(output, 'time-recent-languages.png') });
    await page.locator('#timeClose').click();
    await page.locator('#timeDefaultTranslate').check();
    await page.locator('#timeDefaultTarget').click();
    assert.equal(await options.locator('[data-language="auto"]').count(), 0);
    assert.equal(await options.locator('[data-recent]').getAttribute('data-language'), 'es');
    for (const query of ['es', 'Español', '스페인어']) {
      await page.locator('#timeLanguageQuery').fill(query);
      assert.equal(await options.locator('[data-language="es"]').count(), 1);
      if (query === 'es') assert.equal(await options.locator('button').first().getAttribute('data-language'), 'es');
      assert.equal(await options.locator('[data-recent]').count(), 0);
    }
    await page.locator('#timeClose').click();
    await page.locator('#timeManage > summary').click();
    await page.locator('#timeLogout').click();
    await readyButton(page, 'timeLogin', '로그인');
    await page.locator('#timeDefaultSource').click();
    assert.equal(await options.locator('[data-recent]').count(), 0);
  });
});

test('SW-038 imports and exports without a login, keeps legacy histories read-only and confirms each paid translation', { skip: !enabled }, async () => {
  await withMock(async page => {
    await paidPage(page);
    const previous = page.locator('#jobList [data-job-id="partial-1"]');
    assert.equal(await previous.getByRole('button', { name: '이어하기' }).count(), 0);
    assert.equal(await previous.getByRole('button', { name: '자막 보기' }).isEnabled(), true);
    await page.locator('#navSettings').click();
    for (const selector of ['#apiSettings', '#defaultSettings', '#fileGenerationSettings', '.settings-overview']) {
      assert.equal(await page.locator(selector).isVisible(), false, selector);
    }
    await page.locator('#navVideo').click();
    assert.doesNotMatch(await page.locator('#videoView').innerText(), /개인 API|로컬 AI|마이크 자막/);
    await page.locator('#importSubtitles').click();
    await page.locator('#editorView').waitFor({ state: 'visible' });
    await page.locator('#cueList textarea').first().fill('수정한 원문입니다.');
    await page.locator('#navResults').click();
    await page.locator('#resultsView').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#resultMeta').innerText(), '자막 1개 · 00:00:03');
    assert.equal(await page.locator('#resultPreview').isDisabled(), true);
    for (const ext of ['srt', 'vtt', 'json']) {
      await page.locator('[data-export="' + ext + '"]').click();
      await page.waitForFunction(ext => {
        const status = document.querySelector('#resultExportStatus');
        return status.dataset.format === ext && status.dataset.state === 'success';
      }, ext);
    }
    for (const method of ['timeLogin', 'timeBuy', 'timeTranslate', 'startFileDraft', 'resume']) {
      assert.equal((await calls(page, method)).length, 0, method);
    }
    await page.evaluate(() => { window.mockNative.loginBalance = 15; });
    await page.locator('#timeResult > summary').click();
    await page.locator('#timeResultTarget').click();
    await page.locator('#timeLanguageQuery').fill('ZH-hAnT');
    await page.locator('[data-language="zh-Hant"]').click();
    await page.locator('#timeResultStart').click();
    await readyButton(page, 'timeConfirm', '로그인');
    await page.locator('#timeConfirm').click();
    await readyButton(page, 'timeConfirm', '1분 사용해 번역 시작');
    assert.equal((await calls(page, 'timeTranslate')).length, 0);
    await page.locator('#timeConfirm').click();
    await page.locator('#timeDialog').waitFor({ state: 'hidden' });
    const translations = await calls(page, 'timeTranslate');
    assert.equal(translations.length, 1);
    assert.equal(translations[0].params.targetLanguage, 'zh-Hant');
    assert.match(translations[0].params.requestId, /^[a-f\d-]{36}$/);
    assert.equal(translations[0].params.minutes, 1);
    assert.equal(await page.evaluate(() => window.mockNative.cues['import-2'][0].original), '수정한 원문입니다.');
  });
});

test('SW-038 quotes 12m30s as 13m including one translation, accepts Play prices and reconfirms after top-up', { skip: !enabled }, async () => {
  await withMock(async page => {
    await paidPage(page);
    await page.evaluate(() => { window.mockNative.loginBalance = 5; window.mockNative.pickDurationMs = 750_000; });
    await page.locator('#navVideo').click();
    await page.locator('#pickVideo').click();
    await page.locator('#timeTranslateDraft').check();
    await page.locator('#timeTarget').click();
    await page.locator('#timeLanguageQuery').fill('日本語');
    await page.locator('[data-language="ja"]').click();
    assert.match(await page.locator('#timeEstimate').innerText(), /13분 · 번역 포함/);
    await page.locator('#startFileDraft').click();
    await readyButton(page, 'timeConfirm', '로그인');
    await page.locator('#timeConfirm').click();
    await readyButton(page, 'timeConfirm', '충전하기');
    assert.equal(await page.locator('#timeAfter').textContent(), '8분');
    await page.locator('#timeConfirm').click();
    await readyButton(page, 'timeConfirm', '1,500원 결제하기');
    assert.equal(await page.locator('#timeMinus').isDisabled(), true);
    await page.locator('#timePlus').click();
    assert.equal(await page.locator('#timePrice').innerText(), '2,000원');
    await page.locator('#timeMinus').click();
    await page.locator('#timeConfirm').click();
    await readyButton(page, 'timeConfirm', '사용 시간 다시 확인');
    assert.deepEqual((await calls(page, 'timeBuy')).map(call => call.params),
      [{ accountId: 'fixture-owner', minutes: 30, price: '1,500원', availableMinutes: 5, refundOffsetMinutes: 0, receiptRevision: 0 }]);
    assert.equal((await calls(page, 'startFileDraft')).length, 0);
    await page.locator('#timeConfirm').click();
    await readyButton(page, 'timeConfirm', '13분 사용해 생성 시작');
    assert.equal(await page.locator('#timeAfter').textContent(), '22분');
    assert.equal((await calls(page, 'startFileDraft')).length, 0);
    await page.locator('#timeConfirm').evaluate(button => { button.click(); button.click(); });
    await page.locator('#timeDialog').waitFor({ state: 'hidden' });
    await page.locator('#jobsView .job[data-status=queued]').waitFor();
    const starts = await calls(page, 'startFileDraft');
    assert.equal(starts.length, 1);
    assert.equal(starts[0].params.mode, 'paid');
    assert.equal(starts[0].params.minutes, 13);
    assert.deepEqual(starts[0].params.settings, { sourceLanguage: 'auto', targetLanguage: 'ja', translate: true });
    assert.equal(await page.evaluate(() => window.mockNative.timeAccount.availableMinutes), 22);
    await page.locator('#navSettings').click();
    assert.equal(await page.locator('#timeLogout').isDisabled(), true);
    assert.match(await page.locator('#timeHeld').innerText(), /13분/);
  });
});

test('SW-038 discloses a refund offset and completes a verified credit even when the usable balance stays at zero', { skip: !enabled }, async () => {
  await withMock(async page => {
    await paidPage(page);
    await page.evaluate(() => { window.mockNative.timeAccount.refundOffsetMinutes = 30; });
    await page.locator('#navSettings').click();
    await page.locator('#timeLogin').click();
    await readyButton(page, 'timeRefresh', '새로고침');
    assert.match(await page.locator('#timeOffset').innerText(), /30분/);
    await page.locator('#timeTopUp').click();
    await readyButton(page, 'timeConfirm', '1,500원 결제하기');
    assert.equal(await page.locator('#timeTotal').textContent(), '0분');
    assert.match(await page.locator('#timePurchaseOffset').innerText(), /30분.*차감/);
    await page.screenshot({ path: join(output, 'time-refund-offset.png') });
    await page.locator('#timePlus').click();
    assert.equal(await page.locator('#timeTotal').textContent(), '10분');
    await page.locator('#timeMinus').click();
    await page.locator('#timeConfirm').click();
    await readyButton(page, 'timeConfirm', '닫기');
    assert.equal(await page.locator('#timeTotal').textContent(), '0분');
    assert.equal(await page.locator('#timeOffset').textContent(), '');
    await page.locator('#timeConfirm').click();
    assert.equal((await calls(page, 'timeBuy')).length, 1);
    assert.equal(await page.evaluate(() => window.mockNative.timeAccount.refundOffsetMinutes), 0);
  });
});

test('SW-038 never fabricates a missing price or stale balance and blocks a repeat pending order', { skip: !enabled }, async () => {
  await withMock(async page => {
    await paidPage(page);
    await page.locator('#navSettings').click();
    await page.locator('#timeLogin').click();
    await readyButton(page, 'timeRefresh', '새로고침');
    await page.evaluate(() => {
      window.mockNative.timeAccount.products.shift();
      window.mockNative.purchasePending = true;
      window.nativeEvent({ type: 'timeChanged' });
    });
    await page.locator('#timeTopUp').click();
    await readyButton(page, 'timeRetry', '다시 확인');
    assert.equal(await page.locator('#timeConfirm').isDisabled(), true);
    assert.equal(await page.locator('#timePrice').innerText(), '가격 확인 필요');
    await page.locator('#timePlus').click();
    await readyButton(page, 'timeConfirm', '2,000원 결제하기');
    await page.locator('#timeConfirm').click();
    await readyButton(page, 'timeRetry', '다시 확인');
    assert.equal(await page.locator('#timeConfirm').isDisabled(), true);
    assert.equal(await page.locator('#timePlus').isDisabled(), true);
    assert.match(await page.locator('#timeDialogStatus').innerText(), /다시 결제하지 마세요.*잔액/);
    await page.locator('#timeRetry').click();
    await readyButton(page, 'timeRetry', '다시 확인');
    assert.equal((await calls(page, 'timeBuy')).length, 1);
    // A release or a top-up on a different device cannot confirm this transaction.
    await page.evaluate(() => {
      Object.assign(window.mockNative.timeAccount, { availableMinutes: 40, pending: false });
      window.nativeEvent({ type: 'timeChanged' });
    });
    await page.waitForFunction(() => document.getElementById('timePurchaseBalance').textContent === '40분');
    assert.equal(await page.locator('#timeConfirm').isDisabled(), true);
    assert.equal(await page.locator('#timeConfirm').textContent(), '결제 확인 중');
    await page.locator('#timeClose').click();
    await page.evaluate(() => {
      Object.assign(window.mockNative.timeAccount, { stale: true, availableMinutes: 70, pending: false });
      window.nativeEvent({ type: 'timeChanged' });
    });
    await page.waitForFunction(() => document.getElementById('timeBalance').textContent === '조회 필요');
    assert.equal(await page.locator('#timeHeld').textContent(), '');
    await page.locator('#timeTopUp').click();
    await readyButton(page, 'timeConfirm', '잔액 다시 확인');
    assert.equal((await calls(page, 'timeBuy')).length, 1);
  });
});

test('SW-038 on return a pending purchase can refresh without paying a second time', { skip: !enabled }, async () => {
  await withMock(async page => {
    await paidPage(page);
    await page.locator('#navSettings').click();
    await page.locator('#timeLogin').click();
    await readyButton(page, 'timeRefresh', '새로고침');
    await page.evaluate(() => {
      Object.assign(window.mockNative.timeAccount, { pending: true, message: 'Google Play 확인 중' });
      window.nativeEvent({ type: 'timeChanged' });
    });
    await page.waitForFunction(() => document.getElementById('timeAccountMessage').textContent.includes('다시 결제하지 마세요'));
    assert.equal(await page.locator('#timeTopUp').isDisabled(), true);
    assert.match(await page.locator('#timeAccountMessage').innerText(), /Google Play 확인 중/);
    await page.evaluate(() => {
      Object.assign(window.mockNative.timeAccount, { pending: false, message: '', availableMinutes: 30, receiptRevision: 1 });
    });
    await page.locator('#timeRefresh').click();
    await page.waitForFunction(() => document.getElementById('timeBalance').textContent === '30분');
    assert.equal(await page.locator('#timeTopUp').isEnabled(), true);
    assert.equal((await calls(page, 'timeBuy')).length, 0);
    assert.doesNotMatch(await page.locator('#timeAccountMessage').innerText(), /다시 결제하지/);
  });
});

test('SW-038 keeps paid controls on screen with 160% text, long names and unknown counts', { skip: !enabled }, async () => {
  await withMock(async page => {
    await paidPage(page);
    await page.evaluate(() => {
      const previous = window.mockNative.jobs[1];
      previous.name = '길이가긴파일이름'.repeat(20) + '.mp4';
      window.mockNative.cues[previous.id] = undefined;
      window.nativeEvent({ type: 'timeChanged' });
      document.documentElement.style.fontSize = '160%';
    });
    await page.waitForFunction(() => document.querySelector('[data-job-id="partial-1"] .job-meta-text')
      ?.textContent.includes('자막 수 확인 중'));
    for (const [width, theme] of [[320, 'light'], [390, 'dark']]) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme: theme });
      for (const [tab, selector] of [
        ['navJobs', '#jobsQuickFilters button'], ['navResults', '#resultContent button'],
        ['navSettings', '#timeAccount button'], ['navVideo', '#timeEntry'],
      ]) {
        await page.locator('#' + tab).click();
        await page.locator(selector).first().waitFor({ state: 'visible' });
        const geometry = await page.evaluate(selector => ({
          overflow: document.documentElement.scrollWidth > innerWidth + 1,
          clipped: [...document.querySelectorAll(selector + ', .app-nav button')]
            .filter(node => node.getBoundingClientRect().height)
            .filter(node => node.scrollWidth > node.clientWidth + 1 || node.getBoundingClientRect().height < 48)
            .map(node => node.id || node.textContent),
        }), selector);
        assert.equal(geometry.overflow, false, tab + ' ' + width);
        assert.deepEqual(geometry.clipped, [], tab + ' ' + width);
      }
      await page.locator('#timeEntry').click();
      assert.equal(await page.locator('#timeDialog').evaluate(n => n.scrollWidth <= n.clientWidth + 1), true);
      await page.keyboard.press('Escape');
      await page.locator('#timeDialog').waitFor({ state: 'hidden' });
    }
  });
});
