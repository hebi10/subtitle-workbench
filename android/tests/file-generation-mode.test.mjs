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
    await page.waitForFunction(() => window.mockNative?.calls.some(call => call.method === 'status')).catch(error => {
      if (errors.length) throw new AggregateError(errors, errors.map(item => item.message).join('\n'));
      throw error;
    });
    await callback(page);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await new Promise(done => server.close(done));
  }
}

test('first use can open the video picker before choosing any connection or model', { skip: !enabled }, async () => {
  await withFixture(async page => {
    await page.evaluate(() => {
      window.mockNative.jobs = [];
      window.mockNative.hasPersonalKey = false;
      window.mockNative.fileGeneration = { mode: 'unset', model: { id: 'ko', label: '한국어', installed: false } };
      window.nativeEvent({ type: 'status' });
    });
    await page.locator('#navVideo').click();
    assert.equal(await page.locator('#pickVideo').isVisible(), true);
    await page.locator('#pickVideo').click();
    await page.waitForFunction(() => window.mockNative.calls.some(call => call.method === 'pickFileDraft'));
    const calls = await page.evaluate(() => window.mockNative.calls);
    assert.deepEqual(calls.find(call => call.method === 'pickFileDraft').params, { kind: 'video' });
    assert.equal(calls.some(call => ['pickLocalVideo', 'registerPersonalKey', 'checkConnection', 'startFileDraft', 'resume'].includes(call.method)), false);
  });
});

test('local preparation keeps the chosen file and starts on-device once the model is installed', { skip: !enabled }, async () => {
  await withFixture(async page => {
    await page.evaluate(() => {
      window.mockNative.jobs = [];
      window.mockNative.hasPersonalKey = false;
      window.mockNative.fileGeneration = { mode: 'unset', model: { id: 'ko', language: 'ko', label: '한국어', installed: false } };
      window.nativeEvent({ type: 'status' });
    });
    await page.locator('#navVideo').click();
    await page.locator('#pickVideo').click();
    await page.locator('#draftLocal').check();
    await page.getByRole('button', { name: '언어 모델 준비' }).click();
    await page.waitForFunction(() => window.mockNative.calls.some(call => call.method === 'openLocalModelManager'));
    await page.evaluate(() => {
      window.mockNative.fileGeneration.model.installed = true;
      window.nativeEvent({ type: 'fileGenerationChanged' });
    });
    await page.locator('#startFileDraft').click();
    await page.waitForFunction(() => window.mockNative.calls.some(call => call.method === 'startFileDraft'));
    const calls = await page.evaluate(() => window.mockNative.calls);
    assert.equal(calls.filter(call => call.method === 'pickFileDraft').length, 1);
    assert.equal(calls.find(call => call.method === 'startFileDraft').params.mode, 'local');
    assert.equal(calls.find(call => call.method === 'startFileDraft').params.settings.translationEngine, 'none');
    assert.equal(calls.some(call => ['registerPersonalKey', 'checkPersonalFileKey', 'resume'].includes(call.method)), false);
    await page.evaluate(async () => {
      const app = await import('/app.js');
      await app.nativeCall('status');
      window.nativeEvent({ type: 'status' });
    });
    await page.locator('#fileDraftHeading').getByText('선택한 영상.mp4').waitFor();
    assert.equal(await page.locator('#draftLocal').isChecked(), true);
  });
});

test('key registration and cancellation retain the draft until explicit personal start', { skip: !enabled }, async () => {
  await withFixture(async page => {
    await page.evaluate(() => {
      window.mockNative.jobs = [];
      window.mockNative.hasPersonalKey = false;
      window.mockNative.cancelNextKey = true;
      window.nativeEvent({ type: 'status' });
    });
    await page.locator('#navVideo').click();
    await page.locator('#pickSourceFile').click();
    await page.locator('#draftPersonal').check();
    await page.locator('#draftTranslation').selectOption('personal');
    await page.locator('#draftTarget').selectOption('ja');
    await page.locator('#draftSetup').click();
    await page.waitForFunction(() => !document.getElementById('draftSetup').disabled);
    assert.equal(await page.locator('#draftTarget').inputValue(), 'ja');
    await page.locator('#draftSetup').click();
    await page.locator('#startFileDraft').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#fileDraftHeading').textContent(), '선택한 영상.mp4');
    assert.equal(await page.evaluate(() => window.mockNative.calls.some(call => call.method === 'startFileDraft')), false);
    await page.locator('#startFileDraft').click();
    await page.waitForFunction(() => window.mockNative.calls.some(call => call.method === 'startFileDraft'));
    const started = await page.evaluate(() => window.mockNative.calls.find(call => call.method === 'startFileDraft').params);
    assert.equal(started.mode, 'personal');
    assert.equal(started.settings.targetLanguage, 'ja');
    assert.equal(started.settings.translationEngine, 'personal');
  });
});

test('recreating the WebView with DOM storage disabled restores both choices and the chosen language', { skip: !enabled }, async () => {
  await withFixture(async page => {
    await page.addInitScript(() => {
      Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('DOM storage disabled', 'SecurityError'); } });
    });
    await page.reload();
    await page.locator('#navVideo').click();
    await page.locator('#pickVideo').click();
    await page.locator('#draftLocal').check();
    await page.locator('#draftTranslation').selectOption('personal');
    await page.locator('#draftTarget').selectOption('ja');
    await page.evaluate(async () => {
      const app = await import('/app.js');
      await app.nativeCall('status');
    });
    await page.reload();
    await page.locator('#fileDraftHeading').getByText('선택한 영상.mp4').waitFor();
    assert.equal(await page.locator('#draftLocal').isChecked(), true);
    assert.equal(await page.locator('#draftTranslation').inputValue(), 'personal');
    assert.equal(await page.locator('#draftTarget').inputValue(), 'ja');
  });
});

test('the personal draft and explicit test server action keep their destinations separate', { skip: !enabled }, async () => {
  await withFixture(async page => {
    await page.evaluate(() => {
      window.mockNative.fileGeneration = { mode: 'personal', model: null };
      window.mockNative.cloudMode = 'relay';
      window.mockNative.reviewRelay = { url: 'https://relay.example.org', hasCode: true };
      window.nativeEvent({ type: 'status' });
    });
    await page.locator('#navVideo').click();
    await page.locator('#pickVideo').click();
    await page.locator('#startFileDraft').waitFor({ state: 'visible' });
    assert.match(await page.locator('#draftTransfer').textContent(), /OpenAI/);
    assert.equal(await page.evaluate(() => window.mockNative.calls.some(call => call.method === 'pickVideo')), false);

    await page.locator('#navSettings').click();
    await page.locator('#settingsOpenConnection').click();
    await page.locator('#pickRelayVideo').click();
    await page.waitForFunction(() => window.mockNative.calls.some(call => call.method === 'pickVideo' && call.params.cloudMode === 'relay'));
    assert.equal(await page.evaluate(() => window.mockNative.fileGeneration.mode), 'personal');
  });
});

test('folder lookup selects a named video through the shared draft screen', { skip: !enabled }, async () => {
  await withFixture(async page => {
    await page.locator('#navVideo').click();
    await page.locator('#videoFolder > summary').click();
    await page.locator('#pickVideoFolder').click();
    await page.locator('#folderQuery').fill('없는 이름');
    await page.getByText('촬영 영상 · 검색된 영상이 없습니다.').waitFor();
    await page.locator('#folderQuery').fill('촬영');
    await page.locator('#folderVideos').getByRole('button', { name: '촬영 영상.mp4' }).click();
    await page.locator('#fileDraftHeading').getByText('촬영 영상.mp4').waitFor();
    assert.equal(await page.evaluate(() => window.mockNative.calls.some(call => call.method === 'startFileDraft')), false);
  });
});

test('a gallery share opens the same preparation without picking again or starting work', { skip: !enabled }, async () => {
  await withFixture(async page => {
    await page.evaluate(() => {
      window.mockNative.fileDraft = { id: 'share-1', name: '공유 영상.mp4', durationMs: 9400, requiresCopy: true };
      window.nativeEvent({ type: 'fileDraftChanged' });
    });
    await page.getByRole('heading', { name: '공유 영상.mp4' }).waitFor();
    assert.equal(await page.evaluate(() => window.mockNative.calls.some(call => ['pickFileDraft', 'startFileDraft'].includes(call.method))), false);
  });
});

test('a local translation trial prepares languages explicitly and sends no OpenAI request', { skip: !enabled }, async () => {
  await withFixture(async page => {
    await page.evaluate(() => {
      window.mockNative.hasPersonalKey = false;
      window.mockNative.localTranslationTrial = true;
      window.mockNative.fileGeneration = { mode: 'local', model: { id: 'vosk-ko', language: 'ko', label: '한국어', installed: true } };
      window.nativeEvent({ type: 'status' });
    });
    await page.locator('#navVideo').click();
    await page.locator('#pickVideo').click();
    await page.locator('#draftTranslation').selectOption('local');
    await page.locator('#draftTarget').selectOption('en');
    await page.getByRole('button', { name: '번역 언어 모델 받기' }).click();
    await page.locator('#startFileDraft').click();
    await page.waitForFunction(() => window.mockNative.calls.some(call => call.method === 'startFileDraft'));
    const calls = await page.evaluate(() => window.mockNative.calls);
    const settings = calls.find(call => call.method === 'startFileDraft').params.settings;
    assert.equal(settings.translationEngine, 'local');
    assert.equal(settings.sourceLanguage, 'ko');
    assert.equal(settings.targetLanguage, 'en');
    assert.equal(calls.some(call => ['registerPersonalKey', 'checkPersonalFileKey', 'resume'].includes(call.method)), false);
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
    await page.locator('#microphoneOptions > summary').click();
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
