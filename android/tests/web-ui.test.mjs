import assert from 'node:assert/strict';
import { seedPreparedJob } from './prepared-job-fixture.mjs';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

// Run with PLAYWRIGHT_MODULE pointing to an installed Playwright package.
// This fixture serves source modules directly without copying build assets.
const require = createRequire(import.meta.url);
const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const artifacts = join(root, 'output/android-improvements-ui');
test('Android WebView UI with a mock native bridge', { skip: !process.env.PLAYWRIGHT_MODULE }, async () => {
  const { chromium } = require(process.env.PLAYWRIGHT_MODULE);
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const paths = {
      '/': 'android/web/index.html', '/app.js': 'android/web/app.js', '/styles.css': 'android/web/styles.css', '/editorial-mark-white.png': 'android/web/editorial-mark-white.png',
      '/shared/core.js': 'src/core.js', '/shared/subtitle-editor.js': 'src/subtitle-editor.js',
      '/shared/edit-history.js': 'src/edit-history.js', '/shared/subtitle-player.js': 'src/subtitle-player.js',
    };
    if (!paths[pathname]) { res.writeHead(404).end(); return; }
    try { res.setHeader('Content-Type', pathname.endsWith('.png') ? 'image/png' : pathname.endsWith('.js') ? 'text/javascript; charset=utf-8' : pathname.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/html; charset=utf-8'); res.end(await readFile(join(root, paths[pathname]))); }
    catch { res.writeHead(500).end(); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({ headless: true, ...(process.env.BROWSER_CHANNEL ? { channel: process.env.BROWSER_CHANNEL } : {}) });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
    page.setDefaultTimeout(5000);
    const errors = []; page.on('pageerror', (error) => errors.push(error.message));
    await mkdir(artifacts, { recursive: true });
    await page.addInitScript({ path: join(root, 'android/web/mock-bridge.js') });
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.locator('.job').first().waitFor();
    assert.equal(await page.locator('.job').count(), 2);
    // A native percentage must remain distinct from the number of finished chunks.
    await page.evaluate(() => {
      const job = window.mockNative.jobs[1];
      job.settings = { sourceLanguage: 'en', targetLanguage: 'ko', translate: true, translationModel: 'original-model' };
      job.progress = { percent: 12.5, processedMs: 840000, transcribedChunks: 3, translatedChunks: 2, currentChunk: 3, batchCompleted: 2, batchTotal: 5, extractionPercent: null, elapsedMs: 125000, lastSavedAt: Date.now(), message: '번역 응답을 기다리는 중' };
      window.mockNative.fileGeneration = { mode: 'personal', model: null };
      window.mockNative.hasKey = false;
      window.nativeEvent({ type: 'status' });
    });
    await page.waitForFunction(() => document.getElementById('cloudLiveEntryStatus').textContent.includes('연결 필요'));
    await page.locator('#navVideo').click();
    assert.equal(await page.locator('#pickVideo').isEnabled(), true);
    await page.locator('.job[data-job-id="partial-1"] details.job-inspection').evaluate((node) => { node.open = true; });
    assert.equal(await page.locator('.job[data-job-id="partial-1"]').locator('progress').getAttribute('value'), '12.5');
    assert.match(await page.locator('.job[data-job-id="partial-1"]').innerText(), /전사 3.*번역 2/);
    assert.match(await page.locator('.job[data-job-id="partial-1"]').innerText(), /2 \/ 5/);
    assert.match(await page.locator('.job[data-job-id="partial-1"]').innerText(), /original-model/);
    await page.locator('#navSettings').click();
    await page.locator('#apiSettings > summary').click();
    await page.locator('#apiKey').fill('fixture-key');
    await page.getByRole('button', { name: 'API 키 암호화 저장', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('apiKey').value === '');
    assert.equal(await page.evaluate(() => window.mockNative.calls.some((call) => call.method === 'checkConnection')), false);
    await page.getByRole('button', { name: '연결 확인', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('connectionStatus').textContent.includes('접근 확인'));
    assert.match(await page.locator('#connectionStatus').textContent(), /결제|잔액/);
    await page.evaluate(() => { window.mockNative.failConnection = true; });
    await page.getByRole('button', { name: '연결 확인', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('connectionStatus').textContent.includes('접근할 수 없습니다'));
    assert.equal(await page.locator('#apiKey').inputValue(), '');
    await page.evaluate(() => { window.mockNative.failConnection = false; });
    await page.getByRole('button', { name: '연결 확인', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('connectionStatus').textContent.includes('접근 확인'));
    assert.equal((await page.locator('#appMessage').getAttribute('class')).includes('error'), false, 'successful connection retry clears the obsolete global connection error');
    await page.getByRole('button', { name: '저장된 키 삭제', exact: true }).click();
    assert.equal(await page.evaluate(() => window.mockNative.calls.some((call) => call.method === 'clearKey')), false);
    await page.getByRole('button', { name: '삭제 취소', exact: true }).click();
    assert.equal(await page.locator('#confirmClearKey').isVisible(), false);
    await page.getByRole('button', { name: '저장된 키 삭제', exact: true }).click();
    await page.getByRole('button', { name: '이 기기에서 키 삭제', exact: true }).click();
    await page.waitForFunction(() => !window.mockNative.hasKey);
    await page.locator('#apiKey').fill('fixture-key');
    await page.getByRole('button', { name: 'API 키 암호화 저장', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('apiKey').value === '');
    await page.locator('#navJobs').click();
    const firstRequestId = await page.evaluate(() => window.mockNative.calls[0].id);
    assert.equal(await page.evaluate(() => window.handleNativeBack()), false);
    await page.evaluate(() => window.nativeEvent({ type: 'error', message: '네이티브 처리 오류 테스트' }));
    assert.equal(await page.locator('#appMessage').textContent(), '네이티브 처리 오류 테스트');
    assert.match(await page.locator('#appMessage').getAttribute('class'), /error/);
    await page.evaluate(() => window.nativeEvent({ type: 'notice', message: '네이티브 알림 테스트' }));
    assert.equal(await page.locator('#appMessage').textContent(), '네이티브 알림 테스트');
    assert.equal((await page.locator('#appMessage').getAttribute('class')).includes('error'), false);
    await page.locator('#navSettings').click();
    assert.equal(await page.evaluate(() => window.handleNativeBack()), true);
    await page.locator('#jobsView').waitFor({ state: 'visible' });
    await page.locator('#navSettings').click();
    await page.locator('#defaultSettings > summary').click();
    await page.locator('#sourceLanguage').selectOption('en');
    await page.locator('#targetLanguage').selectOption('ja');
    await page.locator('#advancedSettings').evaluate((node) => { node.open = true; });
    await page.locator('#translationModel').fill('fixture-model');
    await page.evaluate(() => window.nativeEvent({ type: 'status' }));
    await page.waitForFunction(() => !document.getElementById('pickVideo').disabled);
    assert.equal(await page.locator('#translationModel').inputValue(), 'fixture-model');
    await page.getByRole('button', { name: '설정 저장', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('settingsStatus').textContent.includes('기기에 저장했습니다'));
    await page.reload();
    await page.locator('.job').first().waitFor();
    assert.notEqual(await page.evaluate(() => window.mockNative.calls[0].id), firstRequestId);
    assert.equal(await page.locator('#sourceLanguage').inputValue(), 'en');
    assert.equal(await page.locator('#targetLanguage').inputValue(), 'ja');
    assert.equal(await page.locator('#translationModel').inputValue(), 'fixture-model');
    await page.locator('#navSettings').click();
    for (const width of [320, 390, 800]) {
      await page.setViewportSize({ width, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `settings overflow at ${width}px`);
      await page.screenshot({ path: join(artifacts, `settings-${width}.png`), fullPage: true });
    }
    await page.locator('#navVideo').click();
    await seedPreparedJob(page);
    await page.getByRole('button', { name: '생성 시작', exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.mockNative.calls.some((call) => call.method === 'resume')), false);
    await page.locator('#preparedJobs .job[data-job-id="ready-1"] details.job-inspection').evaluate((node) => { node.open = true; });
    assert.match(await page.locator('#preparedJobs .job[data-job-id="ready-1"]').innerText(), /OpenAI.*전송/);
    await page.screenshot({ path: join(artifacts, 'ready-to-start.png'), fullPage: true });
    await page.getByRole('button', { name: '생성 시작', exact: true }).click();
    await page.waitForFunction(() => window.mockNative.calls.some((call) => call.method === 'resume' && call.params.jobId === 'ready-1'));
    await page.locator('#jobsView .job[data-job-id="ready-1"]').getByRole('button', { name: '일시정지', exact: true }).click();
    await page.waitForFunction(() => window.mockNative.jobs.at(-1).status === 'paused');
    await page.evaluate(() => { window.mockNative.jobs.pop(); window.nativeEvent({ type: 'status' }); });
    await page.waitForFunction(() => document.querySelectorAll('.job').length === 2);
    if (await page.locator('#appMessage').isVisible()) await page.locator('#dismissMessage').click();
    assert.equal(await page.locator('#appMessage').isVisible(), false);
    for (const width of [320, 390, 800]) {
      await page.setViewportSize({ width, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `jobs overflow at ${width}px`);
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: join(artifacts, `jobs-${width}.png`), fullPage: true });
      if (width === 390) await page.screenshot({ path: join(artifacts, 'jobs-viewport-390.png') });
    }
    await page.getByRole('button', { name: '자막 편집', exact: true }).click();
    await page.locator('.cue').first().waitFor();
    assert.equal(await page.locator('.cue').count(), 12);
    await page.locator('#editorTools > summary').click();
    await page.locator('#cueJump').fill('#27');
    await page.getByRole('button', { name: '자막으로 이동', exact: true }).click();
    assert.match(await page.locator('#pageInfo').textContent(), /3 \/ 3/);
    assert.equal(await page.locator('.cue[data-index="26"]').evaluate((node) => document.activeElement === node), true);
    await page.locator('#cueJump').fill('00:00:03');
    await page.getByRole('button', { name: '자막으로 이동', exact: true }).click();
    assert.equal(await page.locator('.cue[data-index="1"]').evaluate((node) => document.activeElement === node), true);
    await page.locator('#cueFilter').selectOption('untranslated');
    assert.equal(await page.locator('.cue').count(), 0);
    await page.locator('#cueFilter').selectOption('all');
    await page.locator('#cueJump').fill('00:99:00');
    await page.getByRole('button', { name: '자막으로 이동', exact: true }).click();
    assert.match(await page.locator('#jumpHint').textContent(), /형식/);
    await page.locator('#cueJump').fill('#99999');
    await page.getByRole('button', { name: '자막으로 이동', exact: true }).click();
    assert.match(await page.locator('#jumpHint').textContent(), /저장된 자막이 없습니다/);
    const firstText = page.locator('.cue textarea').first();
    await firstText.fill('수정한 원문 자막 ');
    await page.waitForFunction(() => window.mockNative.cues['complete-1'][0].original === '수정한 원문 자막 ');
    assert.equal(await firstText.evaluate((node) => document.activeElement === node), true);
    const statusCalls = await page.evaluate(() => window.mockNative.calls.filter((call) => call.method === 'status').length);
    await page.waitForFunction((count) => window.mockNative.calls.filter((call) => call.method === 'status').length > count, statusCalls, { timeout: 5000 });
    assert.equal(await firstText.inputValue(), '수정한 원문 자막 ');
    await page.getByRole('button', { name: '다음', exact: true }).click();
    assert.match(await page.locator('#pageInfo').textContent(), /2 \/ 3/);
    await page.getByRole('button', { name: '다음', exact: true }).click();
    assert.equal(await page.getByRole('button', { name: '다음', exact: true }).isDisabled(), true);
    await page.locator('#cueSearch').fill('테스트 번역 자막 27');
    assert.equal(await page.locator('.cue').count(), 1);
    await page.locator('.cue summary').click();
    assert.equal(await page.getByRole('button', { name: '다음 자막과 병합' }).isDisabled(), true);
    await page.locator('#cueSearch').fill('');
    await page.locator('.cue summary').first().click();
    await page.getByRole('button', { name: '중간에서 분할' }).first().click();
    assert.equal(await page.locator('#cueCount').textContent(), '28개');
    await page.getByRole('button', { name: '실행 취소', exact: true }).click();
    assert.equal(await page.locator('#cueCount').textContent(), '27개');
    await page.getByRole('button', { name: '다시 실행', exact: true }).click();
    assert.equal(await page.locator('#cueCount').textContent(), '28개');
    await page.locator('#jumpToExport').click();
    await page.locator('#resultsView').waitFor({ state: 'visible' });
    for (const format of ['SRT', 'VTT', 'JSON']) {
      await page.locator('#exportSection').getByRole('button', { name: `${format} 저장` }).click();
      await page.waitForFunction((format) => window.mockNative.calls.some((call) => call.method === 'export' && call.params.name.endsWith(`.${format.toLowerCase()}`)), format);
    }
    assert.equal(await page.evaluate(() => window.mockNative.calls.filter((call) => call.method === 'export').length), 3);
    await page.locator('#editResult').click();
    await page.locator('#editorView').waitFor({ state: 'visible' });
    await page.evaluate(() => { window.mockNative.failSave = true; });
    await page.locator('.cue textarea').first().fill('저장 실패에도 유지할 원문');
    await page.waitForFunction(() => !document.getElementById('retrySave').hidden);
    assert.equal(await page.evaluate(() => window.handleNativeBack()), true);
    await page.waitForFunction(() => document.getElementById('appMessage').textContent.includes('테스트 저장 실패'));
    assert.equal(await page.locator('#editorView').isVisible(), true);
    await page.locator('#dismissMessage').click();
    await page.locator('#backToJobs').click();
    await page.waitForFunction(() => !document.getElementById('backToJobs').disabled);
    await page.waitForFunction(() => document.getElementById('appMessage').textContent.includes('테스트 저장 실패'));
    assert.equal(await page.locator('#editorView').isVisible(), true);
    await page.evaluate(() => { window.mockNative.failSave = false; });
    await page.getByRole('button', { name: '저장 다시 시도' }).click();
    await page.locator('#retrySave').waitFor({ state: 'hidden' });
    if (await page.locator('#appMessage').isVisible()) await page.locator('#dismissMessage').click();
    await page.locator('#backToJobs').click();
    await page.locator('#resultsView').waitFor({ state: 'visible' });
    await page.locator('#navJobs').click();
    await page.evaluate(() => {
      const job = window.mockNative.jobs[1];
      job.durationMs = 10800000; job.totalChunks = 26; job.status = 'running'; job.stage = 'extracting';
      job.progress.extractionPercent = null;
      window.nativeEvent({ type: 'status' });
    });
    await page.waitForFunction(() => document.querySelector('.job[data-job-id="partial-1"]').textContent.includes('진행률을 기다리는 중'));
    const partialCard = page.locator('.job[data-job-id="partial-1"]');
    assert.match(await partialCard.locator('.job-meta-text').innerText(), /자막 2개 · 03:00:00/);
    assert.match(await partialCard.locator('.job-inspection').textContent(), /처리 구간2 \/ 26/);
    await page.evaluate(() => { window.mockNative.jobs[1].progress.extractionPercent = 37; window.nativeEvent({ type: 'status' }); });
    await page.waitForFunction(() => document.querySelector('.job[data-job-id="partial-1"]').textContent.includes('37%'));
    assert.equal(await page.locator('.job[data-job-id="partial-1"]').locator('progress').getAttribute('value'), '12.5');
    await page.evaluate(() => { window.mockNative.jobs[1].status = 'paused'; window.nativeEvent({ type: 'status' }); });
    await page.getByRole('button', { name: '이어하기', exact: true }).waitFor();
    await page.getByRole('button', { name: '자막 보기', exact: true }).focus();
    await page.evaluate(() => { window.mockNative.jobs[1].progress.elapsedMs = 126000; window.nativeEvent({ type: 'status' }); });
    await page.waitForFunction(() => document.querySelector('.job[data-job-id="partial-1"]').textContent.includes('00:02:06'));
    assert.equal(await page.getByRole('button', { name: '자막 보기', exact: true }).evaluate((node) => document.activeElement === node), true);
    await page.getByRole('button', { name: '자막 보기' }).click();
    await page.waitForFunction(() => document.getElementById('editorName').textContent === '이어하기 테스트.mp4');
    assert.equal(await page.locator('.cue textarea').first().isDisabled(), true);
    const readOnlyLoads = await page.evaluate(() => window.mockNative.calls.filter((call) => call.method === 'loadJob').length);
    await page.evaluate(() => { window.mockNative.jobs[1].progress.elapsedMs += 1000; window.nativeEvent({ type: 'status' }); });
    await page.waitForFunction(() => document.querySelector('.job[data-job-id="partial-1"]').textContent.includes('00:02:07'));
    assert.equal(await page.evaluate(() => window.mockNative.calls.filter((call) => call.method === 'loadJob').length), readOnlyLoads);
    await page.evaluate(() => {
      window.mockNative.cues['partial-1'][0].translated = '새로 저장된 번역 묶음';
      window.mockNative.jobs[1].progress.lastSavedAt += 1000;
      window.nativeEvent({ type: 'status' });
    });
    await page.waitForFunction(() => document.querySelectorAll('.cue textarea')[1].value === '새로 저장된 번역 묶음');
    await page.locator('#backToJobs').click();
    await page.locator('#resultsView').waitFor({ state: 'visible' });
    await page.locator('#navJobs').click();
    await partialCard.locator('details.job-inspection').evaluate((node) => { node.open = true; });
    const resume = partialCard.getByRole('button', { name: '이어하기', exact: true });
    const resumeWithModel = partialCard.getByRole('button', { name: '현재 모델로 이어하기', exact: true });
    // While resume is pending, the "일시정지 1" filter is visible before the job's pause action.
    const pause = partialCard.getByRole('button', { name: '일시정지', exact: true });
    await page.evaluate(() => { window.mockNative.methodDelays = { resume: 500 }; });
    await resume.click();
    await page.evaluate(() => { window.mockNative.jobs[1].progress.elapsedMs = 129000; window.nativeEvent({ type: 'status' }); });
    await page.waitForFunction(() => document.querySelector('.job[data-job-id="partial-1"]').textContent.includes('00:02:09'));
    assert.equal(await resume.isDisabled(), true);
    assert.equal(await resumeWithModel.isDisabled(), true);
    assert.equal(await page.locator('#jobsQuickFilters [data-job-filter="paused"]').isVisible(), true);
    assert.equal(await page.evaluate(() => window.mockNative.calls.filter((call) => call.method === 'resume' && call.params.jobId === 'partial-1').at(-1).params.translationModel), undefined);
    await pause.click();
    await resumeWithModel.click();
    await page.waitForFunction(() => window.mockNative.calls.some((call) => call.method === 'resume' && call.params.translationModel === 'fixture-model'));
    await pause.click();
    await resume.waitFor({ state: 'visible' });
    assert.equal(await page.locator('#jobsQuickFilters [data-job-filter="all"]').getAttribute('aria-pressed'), 'true');
    assert.deepEqual(await page.evaluate(() => window.mockNative.calls
      .filter(call => call.params?.jobId === 'partial-1' && ['pause', 'resume'].includes(call.method))
      .map(call => call.method)), ['resume', 'pause', 'resume', 'pause']);
    await page.locator('#navVideo').click();
    await page.getByRole('button', { name: '자막 불러오기' }).click();
    await page.waitForFunction(() => document.getElementById('editorName').textContent === '가져온 자막.srt');
    assert.equal(await page.locator('#cueCount').textContent(), '1개');
    assert.equal(await page.locator('.cue textarea').first().isDisabled(), false);
    assert.equal(await page.locator('#preview').isDisabled(), true);
    if (!(await page.locator('#editorTools').evaluate((node) => node.open))) await page.locator('#editorTools > summary').click();
    await page.locator('#cueFilter').selectOption('untranslated');
    assert.equal(await page.locator('.cue').count(), 1);
    await page.locator('#cueFilter').selectOption('issues');
    assert.equal(await page.locator('.cue').count(), 0);
    await page.locator('#cueFilter').selectOption('all');
    for (const width of [320, 390, 800]) {
      await page.setViewportSize({ width, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `overflow at ${width}px`);
      await page.screenshot({ path: join(artifacts, `editor-${width}.png`), fullPage: true });
    }
    await page.getByRole('button', { name: '내보내기로 이동', exact: true }).click();
    await page.locator('#resultsView').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#exportSection').evaluate((node) => document.activeElement === node), true);
    assert.deepEqual(errors, []);
  } finally { await browser?.close(); await new Promise((resolve) => server.close(resolve)); }
});
