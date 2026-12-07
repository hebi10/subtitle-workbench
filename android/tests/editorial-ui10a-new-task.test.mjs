import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdir, readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { seedPreparedJob } from './prepared-job-fixture.mjs';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const require = createRequire(import.meta.url);
const enabled = Boolean(process.env.PLAYWRIGHT_MODULE);
const output = join(root, 'output/editorial-2-2a');

const routes = {
  '/': 'android/web/index.html',
  '/styles.css': 'android/web/styles.css',
  '/app.js': 'android/web/app.js',
  '/editorial-mark-white.png': 'android/web/editorial-mark-white.png',
  '/shared/core.js': 'src/core.js',
  '/shared/subtitle-editor.js': 'src/subtitle-editor.js',
  '/shared/edit-history.js': 'src/edit-history.js',
  '/shared/subtitle-player.js': 'src/subtitle-player.js',
};

async function withNativeFixture(callback) {
  const server = createServer(async (request, response) => {
    const file = routes[new URL(request.url, 'http://localhost').pathname];
    if (!file) { response.writeHead(404).end(); return; }
    try {
      const type = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' }[extname(file)];
      response.setHeader('Content-Type', type + (type === 'image/png' ? '' : '; charset=utf-8'));
      response.end(await readFile(join(root, file)));
    } catch { response.writeHead(500).end(); }
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  let browser;
  try {
    const { chromium } = require(process.env.PLAYWRIGHT_MODULE);
    browser = await chromium.launch({ headless: true, ...(process.env.BROWSER_CHANNEL ? { channel: process.env.BROWSER_CHANNEL } : {}) });
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 }, locale: 'ko-KR', colorScheme: 'light',
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript({ path: join(root, 'android/web/mock-bridge.js') });
    await page.goto('http://127.0.0.1:' + server.address().port + '/');
    await page.waitForFunction(() => window.mockNative?.calls.some(item => item.method === 'status'));
    await callback(page);
    assert.deepEqual(errors, [], 'UI-10-A must not introduce WebView JavaScript errors');
    await context.close();
  } finally {
    await browser?.close();
    await new Promise(done => server.close(done));
  }
}

test('UI-10-A preserves task routes with source-first preparation', async () => {
  const html = await readFile(join(root, 'android/web/index.html'), 'utf8');
  const view = html.slice(html.indexOf('<section id="videoView"'), html.indexOf('<section id="jobsView"'));
  for (const id of [
    'pickVideo', 'pickSourceFile', 'importSubtitles', 'fileDraft',
    'draftLocal', 'draftPersonal', 'draftTranslation', 'startFileDraft',
    'preparedJobsHeading', 'preparedJobLabel', 'preparedJobs',
    'openOnDevice', 'openCloudLive', 'openOfflineModel',
  ]) {
    assert.equal((view.match(new RegExp('id="' + id + '"', 'g')) || []).length, 1, id);
  }
  assert.ok(view.indexOf('id="pickVideo"') < view.indexOf('id="fileDraft"'));
  assert.ok(view.indexOf('id="preparedJobs"') < view.indexOf('id="microphoneHeading"'));
  assert.match(view, /id="draftTranscription"[^>]*>/);
  assert.match(view, /모델 다운로드에는 인터넷이 필요/);
  assert.match(html, /id="pickRelayVideo"/);
  for (const phrase of ['7일 보관', '이번 달 $2.34', 'whisper-small-kr', '161 MB']) {
    assert.ok(!view.includes(phrase), 'do not hardcode illustrative data: ' + phrase);
  }
});

test('UI-10-A first use opens both media selectors before requiring model or key setup', { skip: !enabled }, async () => {
  await withNativeFixture(async page => {
    await page.evaluate(() => {
      window.mockNative.jobs = [];
      window.mockNative.hasPersonalKey = false;
      window.mockNative.keyCheck = null;
      window.nativeEvent({ type: 'status' });
    });
    await page.waitForFunction(() => document.querySelector('#jobsSummary').textContent.includes('전체 0개'));
    await page.locator('#navVideo').click();
    assert.equal(await page.locator('#fileDraft').isVisible(), false);
    assert.equal(await page.locator('#preparedJobsHeading').isVisible(), false);
    assert.equal(await page.locator('#importSubtitles').isEnabled(), true);
    await mkdir(output, { recursive: true });
    await page.screenshot({ path: join(output, 'ui10a-first-use-light-390.png'), fullPage: true });

    await page.locator('#pickVideo').click();
    await page.waitForFunction(() => window.mockNative.calls.some(call =>
      call.method === 'pickFileDraft' && call.params.kind === 'video'));
    await page.locator('#fileDraft').waitFor();
    await page.locator('#pickSourceFile').click();
    await page.waitForFunction(() => window.mockNative.calls.some(call =>
      call.method === 'pickFileDraft' && call.params.kind === 'file'));
    assert.equal(await page.locator('#settingsView').isVisible(), false);
    assert.equal(await page.evaluate(() => window.mockNative.calls.some(call =>
      ['checkConnection', 'registerPersonalKey', 'startFileDraft', 'resume'].includes(call.method))), false);
  });
});

test('UI-10-A opening optional actions or reloading does not start work', { skip: !enabled }, async () => {
  await withNativeFixture(async page => {
    for (let visit = 0; visit < 2; visit++) {
      await page.locator('#navVideo').click();
      assert.equal(await page.locator('#pickVideo').isEnabled(), true);
      assert.equal(await page.locator('#importSubtitles').isEnabled(), true);
      assert.equal(await page.locator('#openOnDevice').isVisible(), false);
      await page.locator('#microphoneOptions > summary').click();
      assert.equal(await page.locator('#openOnDevice').isVisible(), true);
      await page.locator('#offlineOptions > summary').click();
      await page.locator('#offlineOptions .local-offline-entry > summary').click();
      assert.equal(await page.locator('#openOfflineModel').isVisible(), true);
      assert.equal(await page.evaluate(() => window.mockNative.calls.some(call =>
        ['pickFileDraft', 'startFileDraft', 'resume', 'openOnDevice', 'openCloudLive',
          'openLocalModelManager', 'checkConnection'].includes(call.method))), false);
      if (visit === 0) {
        await page.reload();
        await page.waitForFunction(() => window.mockNative?.calls.some(item => item.method === 'status'));
      }
    }
  });
});

test('UI-10-A returning user sees stored prepared jobs and responsive actions', { skip: !enabled }, async () => {
  await withNativeFixture(async page => {
    await page.locator('#navVideo').click();
    assert.equal(await page.locator('#preparedJobsHeading').isVisible(), false);
    await seedPreparedJob(page);
    await page.locator('#preparedJobsHeading').waitFor({ state: 'visible' });
    assert.match(await page.locator('#preparedJobs').innerText(), /선택한 영상\.mp4/);

    await mkdir(output, { recursive: true });
    for (const width of [320, 390, 800]) {
      for (const theme of ['light', 'dark']) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme: theme });
        const geometry = await page.evaluate(() => ({
          viewport: innerWidth,
          doc: document.documentElement.scrollWidth,
          fileActions: ['pickVideo', 'pickSourceFile', 'importSubtitles'].map(id => {
            const rect = document.getElementById(id).getBoundingClientRect();
            return { top: rect.top, bottom: rect.bottom, height: rect.height, width: rect.width };
          }),
        }));
        assert.ok(geometry.doc <= geometry.viewport + 1, width + '/' + theme + ': no horizontal overflow');
        assert.ok(geometry.fileActions.every(rect => rect.height >= 48 && rect.width > 0),
          width + '/' + theme + ': file actions remain reachable');
        const [pick, ...secondary] = geometry.fileActions;
        assert.ok(secondary.every(action => action.top >= pick.bottom - 1),
          width + '/' + theme + ': the primary video entry comes before secondary actions');
        if (width === 390) {
          await page.screenshot({
            path: join(output, 'ui10a-returning-' + width + '-' + theme + '.png'), fullPage: true,
          });
        }
      }
    }
  });
});
