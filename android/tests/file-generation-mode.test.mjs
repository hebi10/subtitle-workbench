import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const require = createRequire(import.meta.url);
const enabled = Boolean(process.env.PLAYWRIGHT_MODULE);
const routes = new Map([
  ['/', 'android/web/index.html'],
  ...['styles.css', 'app.js', 'editorial-mark-white.png'].map(name => ['/' + name, 'android/web/' + name]),
  ...['core.js', 'subtitle-editor.js', 'edit-history.js', 'subtitle-player.js'].map(name => ['/shared/' + name, 'src/' + name]),
]);
const projectFile = file => new URL('../../' + file, import.meta.url);

async function withFixture(callback) {
  const server = createServer(async (request, response) => {
    const file = routes.get(new URL(request.url, 'http://localhost').pathname);
    if (!file) { response.writeHead(404).end(); return; }
    const type = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.png': 'image/png' }[extname(file)];
    try {
      response.setHeader('Content-Type', type + (type === 'image/png' ? '' : '; charset=utf-8'));
      response.end(await readFile(projectFile(file)));
    } catch { response.writeHead(500).end(); }
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  let browser;
  try {
    const { chromium } = require(process.env.PLAYWRIGHT_MODULE);
    const channel = process.env.BROWSER_CHANNEL;
    browser = await chromium.launch({ headless: true, ...(channel ? { channel } : {}) });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'ko-KR' });
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript({ path: fileURLToPath(projectFile('android/web/mock-bridge.js')) });
    await page.goto('http://127.0.0.1:' + server.address().port + '/');
    await page.waitForFunction(() => window.mockNative?.calls.some(call => call.method === 'status'));
    await callback(page);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await new Promise(done => server.close(done));
  }
}

test('new users prepare a local language once and select a file without a cloud request', { skip: !enabled }, async () => {
  await withFixture(async page => {
    await page.evaluate(() => {
      window.mockNative.jobs = [];
      window.mockNative.hasPersonalKey = false;
      window.mockNative.fileGeneration = { mode: 'unset', model: { id: 'ko', label: '한국어', installed: false } };
      window.nativeEvent({ type: 'status' });
    });
    await page.locator('#navVideo').click();
    await page.locator('#openConnection').getByText('생성 방식 선택').waitFor();
    await page.locator('#openConnection').click();
    const summary = await page.locator('#fileGenerationSummary').boundingBox();
    assert.ok(summary && summary.width >= 100, 'settings status must have room for a full label');
    await page.locator('#fileGenerationLocal').check();
    await page.locator('#fileGenerationModel').getByText('모델 다운로드').waitFor();
    await page.reload();
    await page.locator('#navSettings').click();
    await page.waitForFunction(() => document.getElementById('fileGenerationLocal').checked);
    await page.locator('#fileGenerationModel').getByText('모델 다운로드').waitFor();
    await page.locator('#fileGenerationModel').click();
    await page.waitForFunction(() => window.mockNative.calls.some(call => call.method === 'openLocalModelManager'));
    await page.evaluate(() => {
      window.mockNative.fileGeneration.model.installed = true;
      window.nativeEvent({ type: 'status' });
    });
    await page.locator('#navVideo').click();
    await page.waitForFunction(() => !document.getElementById('pickVideo').disabled);
    await page.locator('#pickVideo').click();
    await page.waitForFunction(() => window.mockNative.calls.some(call => call.method === 'pickLocalVideo'));
    assert.equal(await page.evaluate(() => window.mockNative.calls.some(call => ['pickVideo', 'checkConnection', 'resume'].includes(call.method))), false);
    assert.match(await page.locator('#fileCapacity').textContent(), /60분/);
    assert.equal(await page.locator('#importSubtitles').isEnabled(), true);
  });
});

test('the main personal action and the explicit test server action keep their destinations separate', { skip: !enabled }, async () => {
  await withFixture(async page => {
    await page.evaluate(() => {
      window.mockNative.fileGeneration = { mode: 'personal', model: null };
      window.mockNative.cloudMode = 'relay';
      window.mockNative.reviewRelay = { url: 'https://relay.example.org', hasCode: true };
      window.nativeEvent({ type: 'status' });
    });
    await page.locator('#navVideo').click();
    await page.waitForFunction(() => document.getElementById('pickVideo').disabled);
    await page.locator('#openConnection').click();
    await page.locator('#fileGenerationUsePersonal').click();
    await page.locator('#navVideo').click();
    await page.waitForFunction(() => !document.getElementById('pickVideo').disabled);
    await page.locator('#pickVideo').click();
    await page.waitForFunction(() => window.mockNative.calls.some(call => call.method === 'pickVideo'));
    assert.equal(await page.evaluate(() => window.mockNative.calls.find(call => call.method === 'pickVideo').params.cloudMode), 'personal');

    await page.evaluate(() => {
      window.mockNative.cloudMode = 'relay';
      window.nativeEvent({ type: 'status' });
    });
    await page.locator('#navSettings').click();
    await page.locator('#settingsOpenConnection').click();
    await page.locator('#pickRelayVideo').click();
    await page.waitForFunction(() => window.mockNative.calls.some(call => call.method === 'pickVideo' && call.params.cloudMode === 'relay'));
    assert.equal(await page.evaluate(() => window.mockNative.fileGeneration.mode), 'personal');
  });
});

test('installing a model from the first-use shortcut offers an explicit local start', { skip: !enabled }, async () => {
  await withFixture(async page => {
    await page.evaluate(() => {
      window.mockNative.jobs = [];
      window.mockNative.hasPersonalKey = false;
      window.mockNative.fileGeneration = { mode: 'unset', model: { id: 'ko', label: '한국어', installed: false } };
      window.nativeEvent({ type: 'status' });
    });
    await page.locator('#navVideo').click();
    await page.locator('#guideOffline').click();
    await page.locator('#openOfflineModel').click();
    await page.waitForFunction(() => window.mockNative.calls.some(call => call.method === 'openLocalModelManager'));
    await page.evaluate(() => {
      window.mockNative.fileGeneration.model.installed = true;
      window.nativeEvent({ type: 'fileGenerationChanged' });
    });
    await page.getByRole('button', { name: '로컬 AI로 시작', exact: true }).waitFor({ timeout: 4000 });
    assert.match(await page.locator('#localModelReadiness').textContent(), /한국어 모델 설치됨/);
    assert.equal(await page.locator('#changeFileGeneration').isVisible(), true);
    assert.equal(await page.evaluate(() => window.mockNative.fileGeneration.mode), 'unset');
    await page.getByRole('button', { name: '로컬 AI로 시작', exact: true }).click();
    await page.waitForFunction(() => document.activeElement?.id === 'pickVideo');
    assert.equal(await page.evaluate(() => window.mockNative.fileGeneration.mode), 'local');
    assert.equal(await page.evaluate(() => window.mockNative.calls.some(call => ['pickVideo', 'pickLocalVideo'].includes(call.method))), false);
    await page.locator('#pickVideo').click();
    await page.waitForFunction(() => window.mockNative.calls.some(call => call.method === 'pickLocalVideo'));
  });
});

test('saving the file generation mode keeps the radio reachable with arrow keys', { skip: !enabled }, async () => {
  await withFixture(async page => {
    await page.locator('#navSettings').click();
    const local = page.locator('#fileGenerationLocal');
    await local.focus();
    await local.press('Space');
    await page.getByRole('button', { name: '모델 다운로드', exact: true }).waitFor();
    await page.locator('#fileGenerationChoices:not([disabled])').waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'fileGenerationLocal');
    await local.press('ArrowRight');
    await page.waitForFunction(() => window.mockNative.fileGeneration.mode === 'personal' &&
      !document.getElementById('fileGenerationChoices').disabled);
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'fileGenerationPersonal');
  });
});

test('the two microphone buttons keep common Korean words on one line at 390px', { skip: !enabled }, async () => {
  await withFixture(async page => {
    await page.locator('#navVideo').click();
    for (const selector of ['#openOnDevice', '#openCloudLive']) {
      const sameLine = await page.locator(selector).evaluate(button => {
        const iterator = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
        let text;
        while ((text = iterator.nextNode()) && !text.data.includes('자막')) {}
        if (!text) return false;
        const start = text.data.indexOf('자막');
        const range = document.createRange();
        range.setStart(text, start);
        range.setEnd(text, start + 2);
        const rects = [...range.getClientRects()].filter(rect => rect.width > 0);
        return rects.length > 0 && new Set(rects.map(rect => rect.top)).size === 1;
      });
      assert.ok(sameLine, selector + ' splits the Korean word 자막');
    }
  });
});

test('Android imports multiline cues and rejects an invalid file before creating a job', { skip: !enabled }, async () => {
  await withFixture(async page => {
    await page.evaluate(() => {
      const postMessage = window.Native.postMessage;
      let selected = false;
      window.Native.postMessage = (raw) => {
        const { id, method } = JSON.parse(raw);
        if (method !== 'importSubtitles') return postMessage(raw);
        const text = selected ? '1\n00:00:01,000 --> 00:00:02,000\n첫 문장\n다음 문장\n' : '시간이 없는 자막';
        selected = true;
        queueMicrotask(() => window.nativeResult({ id, result: { name: '테스트.srt', text } }));
      };
    });
    const existingCount = await page.evaluate(() => window.mockNative.jobs.length);
    await page.locator('#navVideo').click();
    await page.locator('#importSubtitles').click();
    await page.waitForFunction(() => document.querySelector('#appMessage').textContent.includes('읽을 수 있는 자막이 없습니다'));
    assert.equal(await page.evaluate(() => window.mockNative.jobs.length), existingCount);
    assert.equal(await page.evaluate(() => window.mockNative.calls.some(call => call.method === 'importCues')), false);

    await page.locator('#importSubtitles').click();
    await page.locator('#editorView').waitFor();
    assert.equal(await page.evaluate(() => window.mockNative.calls.find(call => call.method === 'importCues').params.cues[0].original), '첫 문장\n다음 문장');
    await page.locator('#editorTools > summary').click();
    await page.locator('#cueSearch').fill('문장 다음');
    assert.match(await page.locator('#cueList').innerText(), /첫 문장\s+다음 문장/);
  });
});
