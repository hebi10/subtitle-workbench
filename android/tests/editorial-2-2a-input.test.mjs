import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const require = createRequire(import.meta.url);
const enabled = Boolean(process.env.PLAYWRIGHT_MODULE);

test('2-A offers direct file actions and separate microphone and model access', async () => {
  const html = await readFile(join(root, 'android/web/index.html'), 'utf8');
  const view = html.slice(html.indexOf('<section id="videoView"'), html.indexOf('<section id="jobsView"'));
  const file = view.indexOf('<section class="file-source');
  const mic = view.indexOf('id="microphoneOptions"');
  const model = view.indexOf('id="offlineOptions"');
  assert.ok(file >= 0 && file < mic && mic < model);
  for (const id of ['videoHeading', 'pickVideo', 'pickSourceFile', 'importSubtitles', 'fileDraft',
    'preparedJobLabel', 'preparedJobs', 'openOnDevice', 'openCloudLive', 'cloudLiveNotice', 'openOfflineModel']) {
    assert.equal((view.match(new RegExp('id="' + id + '"', 'g')) || []).length, 1, id);
  }
  assert.ok(view.indexOf('id="pickVideo"') < view.indexOf('id="fileDraft"'));
  assert.match(view, /id="draftTranslation"/);
});

test('fresh microphone attempts never reuse the recognizer that owned an earlier listener', async () => {
  const activity = await readFile(join(root,
    'android/app/src/main/java/com/haebi/subtitle/OnDeviceRecognitionActivity.java'), 'utf8');
  const begin = activity.slice(activity.indexOf('private void startListening()'), activity.indexOf('private void stopListening()'));
  assert.match(begin, /recognizer = SpeechRecognizer\.createOnDeviceSpeechRecognizer\(this\);\s*recognizer\.setRecognitionListener/);
  assert.match(begin, /catch \(RuntimeException error\) \{\s*endListening\(true\)/);
  assert.match(activity, /SpeechRecognizer finished = recognizer;\s*recognizer = null;[\s\S]*?finished\.destroy\(\)/);
  assert.match(activity, /private void cancelListening\(String message\) \{\s*if \(!recognizing\) return;\s*endListening\(true\)/);
  assert.match(activity, /modelRecognizer\.checkRecognitionSupport\(/);
});

test('2-A real browser has usable file action, source cards and original native actions', { skip: !enabled }, async () => {
  const routes = {
    '/': 'android/web/index.html', '/app.js': 'android/web/app.js',
    '/styles.css': 'android/web/styles.css', '/editorial-mark-white.png': 'android/web/editorial-mark-white.png',
    '/shared/core.js': 'src/core.js', '/shared/subtitle-editor.js': 'src/subtitle-editor.js',
    '/shared/edit-history.js': 'src/edit-history.js', '/shared/subtitle-player.js': 'src/subtitle-player.js',
  };
  const server = createServer(async (req, res) => {
    const file = routes[new URL(req.url, 'http://localhost').pathname];
    if (!file) { res.writeHead(404).end(); return; }
    try {
      res.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript; charset=utf-8' :
        file.endsWith('.css') ? 'text/css; charset=utf-8' :
        file.endsWith('.png') ? 'image/png' : 'text/html; charset=utf-8');
      res.end(await readFile(join(root, file)));
    } catch { res.writeHead(500).end(); }
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { chromium } = require(process.env.PLAYWRIGHT_MODULE);
  let browser;
  try {
    browser = await chromium.launch({ headless: true, ...(process.env.BROWSER_CHANNEL ? { channel: process.env.BROWSER_CHANNEL } : {}) });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'light' });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    await page.addInitScript({ path: join(root, 'android/web/mock-bridge.js') });
    await page.goto('http://127.0.0.1:' + server.address().port + '/');
    await page.waitForFunction(() => window.mockNative?.calls.some(c => c.method === 'status') && document.querySelector('.job'));
    await page.locator('#navVideo').click();
    assert.equal(await page.locator('#pickVideo').isEnabled(), true);
    assert.equal(await page.locator('#pickSourceFile').isEnabled(), true);
    assert.equal(await page.locator('#fileDraft').isVisible(), false);
    await page.locator('#microphoneOptions > summary').click();
    assert.equal(await page.locator('#openOnDevice').isVisible(), true);
    assert.match(await page.locator('#cloudLiveEntryStatus').innerText(), /전송·요금/);
    await page.locator('#microphoneOptions > summary').click();
    await mkdir(join(root, 'output/editorial-2-2a'), { recursive: true });
    for (const width of [320, 390, 800]) {
      for (const theme of ['light', 'dark']) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme: theme });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1),
          false, width + 'px ' + theme + ' overflows horizontally');
        const nav = await page.locator('.app-nav').boundingBox();
        const pick = await page.locator('#pickVideo').boundingBox();
        assert.ok(pick && pick.y + pick.height <= nav.y,
          'primary file picker visible above navigation at ' + width + 'px ' + theme);
        assert.equal(await page.locator('#videoView .microphone-source .local-caption-entry').count(), 2);
        assert.equal(await page.locator('#videoView .offline-source .local-offline-entry').count(), 1);
        if (width === 390 || width === 800) {
          await page.screenshot({
            path: join(root, 'output/editorial-2-2a', 'input-' + width + '-' + theme + '.png'),
            fullPage: true,
          });
        }
      }
    }
    await page.locator('#navSettings').click();
    assert.equal(await page.locator('#settingsView').isVisible(), true);
    assert.equal(await page.locator('#fileGenerationPersonal').isChecked(), true);
    await page.locator('#settingsOpenConnection').click();
    assert.equal(await page.locator('#apiSettings').evaluate(node => node.open), true);
    await page.locator('#navVideo').click();
    await page.locator('#offlineOptions > summary').click();
    if (!(await page.locator('#videoView .local-offline-entry').evaluate(node => node.open))) {
      await page.locator('#videoView .local-offline-entry > summary').click();
    }
    await page.locator('#openOfflineModel').click();
    await page.waitForFunction(() => window.mockNative.calls.some(c => c.method === 'openLocalModelManager'));
    assert.deepEqual(await page.locator('.app-nav button').allTextContents(), ['영상 추가','작업','결과','설정']);
    await context.close();
  } finally {
    await browser?.close();
    await new Promise((done) => server.close(done));
  }
});

test('UI-09-C offers video and subtitle selection without a generation prerequisite', { skip: !enabled }, async () => {
  const routes = {
    '/': 'android/web/index.html', '/app.js': 'android/web/app.js',
    '/styles.css': 'android/web/styles.css', '/editorial-mark-white.png': 'android/web/editorial-mark-white.png',
    '/shared/core.js': 'src/core.js', '/shared/subtitle-editor.js': 'src/subtitle-editor.js',
    '/shared/edit-history.js': 'src/edit-history.js', '/shared/subtitle-player.js': 'src/subtitle-player.js',
  };
  const server = createServer(async (req, res) => {
    const path = routes[new URL(req.url, 'http://localhost').pathname];
    if (!path) { res.writeHead(404).end(); return; }
    try {
      res.setHeader('Content-Type', path.endsWith('.js') ? 'text/javascript; charset=utf-8' :
        path.endsWith('.css') ? 'text/css; charset=utf-8' : path.endsWith('.png') ? 'image/png' : 'text/html; charset=utf-8');
      res.end(await readFile(join(root, path)));
    } catch { res.writeHead(500).end(); }
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  let browser;
  try {
    const { chromium } = require(process.env.PLAYWRIGHT_MODULE);
    browser = await chromium.launch({ headless: true, ...(process.env.BROWSER_CHANNEL ? { channel: process.env.BROWSER_CHANNEL } : {}) });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ko-KR' });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    await page.addInitScript({ path: join(root, 'android/web/mock-bridge.js') });
    await page.goto('http://127.0.0.1:' + server.address().port + '/');
    await page.waitForFunction(() => window.mockNative?.calls.some(c => c.method === 'status') && document.querySelector('.job'));
    await page.locator('#navVideo').click();
    await page.evaluate(() => {
      window.mockNative.hasKey = false;
      window.nativeEvent({ type: 'status' });
    });
    await page.waitForFunction(() => document.querySelector('#cloudLiveEntryStatus').textContent.includes('연결 필요'));
    for (const id of ['pickVideo', 'pickSourceFile', 'importSubtitles', 'openOnDevice', 'openOfflineModel']) {
      assert.equal(await page.locator('#' + id).isEnabled(), true, id);
    }
    await page.locator('#importSubtitles').click();
    await page.waitForFunction(() => window.mockNative.calls.some(c => c.method === 'importSubtitles'));
    await page.locator('#editorView').waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => window.mockNative.calls.some(c =>
      ['pickFileDraft', 'pickVideo', 'startFileDraft', 'resume', 'checkConnection'].includes(c.method))), false);
    await context.close();
  } finally {
    await browser?.close();
    await new Promise(done => server.close(done));
  }
});
