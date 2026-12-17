import assert from 'node:assert/strict';
import { seedPreparedJob } from './prepared-job-fixture.mjs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const require = createRequire(import.meta.url);
const enabled = Boolean(process.env.PLAYWRIGHT_MODULE);
const output = join(root, 'output/ui09h');
const widths = [320, 360, 390, 432, 800, 1280];
const themes = ['light', 'dark'];
const nativeRoutes = {
  '/': 'android/web/index.html',
  '/styles.css': 'android/web/styles.css',
  '/app.js': 'android/web/app.js',
  '/editorial-mark-white.png': 'android/web/editorial-mark-white.png',
  '/shared/core.js': 'src/core.js',
  '/shared/subtitle-editor.js': 'src/subtitle-editor.js',
  '/shared/edit-history.js': 'src/edit-history.js',
  '/shared/subtitle-player.js': 'src/subtitle-player.js',
};

function serve(native) {
  return createServer(async (request, response) => {
    const uri = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    const path = native ? nativeRoutes[uri]
      : uri === '/' ? 'index.html'
      : uri.startsWith('/tests/assets/') ? uri.slice('/tests/'.length)
      : uri.slice(1);
    const allowed = native ? Boolean(path) : /^(?:index\.html|styles\.css|favicon\.ico|favicon\.png|apple-touch-icon\.png|assets\/brand\/editorial-mark-white\.png|tests\/browser-workflow\.html|tests\/browser-workflow\.mjs|src\/[a-z0-9-]+\.js|assets\/[a-z0-9._/-]+)$/i.test(path || '');
    if (!allowed || !path || path.includes('..')) { response.writeHead(404).end(); return; }
    const file = resolve(root, path);
    if (!file.startsWith(root + sep)) { response.writeHead(404).end(); return; }
    try {
      const mime = { '.html': 'text/html', '.mjs': 'text/javascript', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.ico': 'image/x-icon' }[extname(file)] || 'application/octet-stream';
      response.setHeader('Content-Type', mime + (mime.startsWith('text/') ? '; charset=utf-8' : ''));
      response.end(await readFile(file));
    } catch { response.writeHead(404).end(); }
  });
}

async function useBrowser(native, action) {
  const server = serve(native);
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  let browser;
  try {
    const { chromium } = require(process.env.PLAYWRIGHT_MODULE);
    browser = await chromium.launch({ headless: true, ...(process.env.BROWSER_CHANNEL ? { channel: process.env.BROWSER_CHANNEL } : {}) });
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 }, colorScheme: 'light',
      locale: 'ko-KR', acceptDownloads: true, reducedMotion: 'reduce',
    });
    const page = await context.newPage();
    page.setDefaultTimeout(18000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    if (native) await page.addInitScript({ path: join(root, 'android/web/mock-bridge.js') });
    const base = 'http://127.0.0.1:' + server.address().port;
    await page.goto(base + '/');
    if (native) await page.waitForFunction(() => window.mockNative?.calls.some(c => c.method === 'status') && document.querySelector('.job'));
    await action(page, base);
    assert.deepEqual(errors, [], (native ? 'WebView mock' : 'web') + ' JS exceptions');
    await context.close();
  } finally {
    await browser?.close();
    await new Promise(done => server.close(done));
  }
}

async function measure(page, device, screen, width, theme) {
  const metrics = await page.evaluate(native => {
    const nav = document.querySelector(native ? '.app-nav' : '.workspace-tabs');
    const box = nav.getBoundingClientRect();
    return {
      documentWidth: document.documentElement.scrollWidth,
      viewportWidth: innerWidth, viewportHeight: innerHeight,
      navTop: box.top, navBottom: box.bottom,
      buttons: [...nav.querySelectorAll('button')].map(node => ({
        text: node.textContent.trim(),
        height: node.getBoundingClientRect().height,
        overflowX: node.scrollWidth > node.clientWidth + 2,
        overflowY: node.scrollHeight > node.clientHeight + 2,
      })),
    };
  }, device === 'android-webview-mock');
  assert.ok(metrics.documentWidth <= width + 1, device + ' ' + screen + ' ' + width + ' ' + theme + ' horizontal overflow');
  assert.ok(metrics.buttons.every(b => b.height >= 48 && !b.overflowX && !b.overflowY),
    device + ' ' + screen + ' ' + width + ' ' + theme + ' clipped navigation');
  if (device === 'android-webview-mock') {
    assert.ok(metrics.navTop >= -1 && metrics.navBottom <= metrics.viewportHeight + 1,
      screen + ' ' + width + ' ' + theme + ' hidden fixed bottom navigation');
  }
  return { device, screen, width, theme, ...metrics };
}

test('Android CI reuses only Gradle dependencies from a successful build after a Maven rate limit', async () => {
  const action = await readFile(join(root, '.github/actions/prepare-android-debug/action.yml'), 'utf8');
  assert.match(action, /hashFiles\('android\/\*\*\/\*\.gradle'.*gradle-wrapper\.properties'/);
  const build = action.indexOf('assembleDebug assembleDebugAndroidTest');
  const save = action.indexOf('uses: actions/cache/save@');
  const recovery = action.lastIndexOf('uses: actions/cache/restore@');
  const initial = action.indexOf('uses: actions/cache/restore@');
  assert.ok(initial >= 0 && initial < build && build < save && save < recovery);
  assert.match(action.slice(build, save), /echo 'limited=true' >> "\$GITHUB_OUTPUT"/);
  assert.equal(action.match(/if: steps\.assemble\.outputs\.limited == 'true'/g)?.length, 2);
  assert.match(action, /cache-hit != 'true' && steps\.assemble\.outputs\.limited != 'true'/);
  assert.match(action.slice(recovery), /fail-on-cache-miss: true/);
  assert.equal(action.match(/key: .*steps\.deps\.outputs\.cache-primary-key/g)?.length, 2);
  assert.equal(action.match(/~\/\.gradle\/caches\/modules-2/g)?.length, 3);
  assert.doesNotMatch(action, /restore-keys:|\.apk|app\/build|gradle\.properties|cache: gradle/);
  assert.match(action.slice(recovery), /--offline .*assembleDebug assembleDebugAndroidTest/);
});

test('Android CI limits the Maven retry to APK assembly and keeps verification mandatory', async () => {
  const action = await readFile(join(root, '.github/actions/prepare-android-debug/action.yml'), 'utf8');
  assert.match(action, /assembleDebug assembleDebugAndroidTest/);
  assert.match(action, /Received status code 429/);
  assert.doesNotMatch(action, /connectedDebugAndroidTest|testDebugUnitTest|lintDebug|continue-on-error/);
  for (const name of ['verify', 'android-time-admission', 'ui09a-state-baseline', 'offline-vosk-real-model']) {
    const source = await readFile(join(root, '.github/workflows/' + name + '.yml'), 'utf8');
    const setup = source.indexOf('uses: ./.github/actions/prepare-android-debug');
    const check = source.indexOf(name === 'verify' ? 'testDebugUnitTest lintDebug' : 'uses: reactivecircus/android-emulator-runner');
    assert.ok(setup >= 0 && check > setup, name + ' must assemble before testing');
  }
});

test('UI-09-H keeps all screen, security and screenshot provenance contracts', async () => {
  const [web, mobile, release, baseline, deviceFixture] = await Promise.all([
    readFile(join(root, 'index.html'), 'utf8'),
    readFile(join(root, 'android/web/index.html'), 'utf8'),
    readFile(join(root, '.github/workflows/play-internal.yml'), 'utf8'),
    readFile(join(root, '.github/workflows/ui09a-state-baseline.yml'), 'utf8'),
    readFile(join(root, 'android/app/src/androidTest/java/com/haebi/subtitle/EditorialUi09aStateMatrixDeviceTest.java'), 'utf8'),
  ]);
  for (const id of ['panel-generate', 'panel-edit', 'panel-export', 'generateWorkflowStatus', 'editorWorkspaceStatus',
    'exportWorkflowStatus', 'editorCueContext', 'editorBody', 'exportResultSelect', 'exportDownloadStatus']) {
    assert.equal((web.match(new RegExp('id="' + id + '"', 'g')) || []).length, 1, id);
  }
  for (const id of ['videoView', 'jobsView', 'resultsView', 'editorView', 'settingsView', 'pickVideo',
    'importSubtitles', 'openOnDevice', 'openCloudLive', 'openOfflineModel', 'resultMediaStatus',
    'resultExportStatus', 'saveStatus', 'retrySave', 'confirmClearKey', 'confirmClearReviewRelay']) {
    assert.equal((mobile.match(new RegExp('id="' + id + '"', 'g')) || []).length, 1, id);
  }
  assert.match(mobile, /id="apiKey" type="password"/);
  assert.match(mobile, /id="reviewRelayCode" type="password"/);
  assert.match(release, /skip-play/);
  assert.match(baseline, /editorial-ui09h-integrated\.test\.mjs/);
  assert.match(baseline, /api-level:\s*35/);
  // The real file picker rejects video-only drafts before showing the estimate.
  assert.doesNotMatch(baseline, /\s-an\s/);
  assert.match(baseline, /ffprobe .*?-select_streams a:0/);
  assert.match(deviceFixture, /METADATA_KEY_HAS_AUDIO/);
  assert.match(deviceFixture, /MediaStore\.Video\.Media\.getContentUri\(MediaStore\.VOLUME_EXTERNAL_PRIMARY\)/);
  assert.match(deviceFixture, /try \(TestVideo video = new TestVideo\(context\)\)/);
  assert.match(deviceFixture, /drafts\.copy\(selected, new CancellationSignal\(\),/);
  assert.match(deviceFixture, /Uri media = retainTestVideo\(context\);[\s\S]*capturePreview\(context, media, attached, label\)/);
  const capture = await readFile(join(root, 'scripts/ui09a/capture-android.sh'), 'utf8');
  assert.match(capture, /am wait-for-broadcast-barrier[\s\S]+EditorialUi09aStateMatrixDeviceTest/);
  const pull = capture.indexOf('adb pull /sdcard/Android/data/com.haebi.subtitle/files/ui09a-state-matrix/');
  assert.ok(pull >= 0 && pull < capture.indexOf("grep -q 'OK (1 test)'"),
    'keep partial captures for diagnosing a failed matrix');
  assert.match(deviceFixture, /ui09a-state-matrix/);
  assert.match(deviceFixture, /getWritableDatabase\(\)\.delete\("jobs", "id=\?", args\)/);
});

test('UI-09-H web 3 tabs: 36 configurations, actual SRT download bytes and short viewport', { skip: !enabled }, async () => {
  await useBrowser(false, async (page, base) => {
    assert.equal(await page.locator('#startButton').isDisabled(), true);
    await page.goto(base + '/tests/browser-workflow.html');
    await page.waitForFunction(() => window.__workflowDone === true, null, { timeout: 90000 });
    const report = JSON.parse(await page.locator('#workflowResults').textContent());
    assert.equal(report.failed, 0, JSON.stringify(report.results.filter(r => !r.passed)));
    await page.locator('#workflowResults').evaluate(node => { node.hidden = true; });
    // The full fixture can finish with a filtered result; use a known editable job.
    const completedId = await page.locator('#jobResultSelect option').evaluateAll(options =>
      options.find(option => option.textContent.includes('first.mp4'))?.value);
    assert.ok(completedId, 'completed fixture result required for short-screen editing');
    await page.locator('#jobResultSelect').selectOption(completedId);
    await page.locator('#editorSearch').fill('');
    await page.locator('#editorStatusFilter').selectOption('all');

    const matrix = [];
    await mkdir(output, { recursive: true });
    for (const width of widths) {
      await page.setViewportSize({ width, height: 844 });
      for (const theme of themes) {
        await page.emulateMedia({ colorScheme: theme });
        for (const tab of ['generate', 'edit', 'export']) {
          await page.locator('#tab-' + tab).click();
          assert.equal(await page.locator('#tab-' + tab).getAttribute('aria-selected'), 'true');
          assert.equal(await page.locator('#panel-' + tab).isVisible(), true);
          const status = await page.locator('#' + ({ generate: 'generateWorkflowStatus', edit: 'editorWorkspaceStatus', export: 'exportWorkflowStatus' }[tab])).getAttribute('data-state');
          assert.ok(status && status.length, tab + ': missing state');
          matrix.push({ ...(await measure(page, 'web', tab, width, theme)), status });
          if ([390, 1280].includes(width)) {
            await page.evaluate(() => window.scrollTo(0, 0));
            await page.screenshot({ path: join(output, 'web-' + tab + '-' + width + '-' + theme + '.png'),
              animations: 'disabled', fullPage: false });
          }
        }
      }
    }
    assert.equal(matrix.length, 36);

    await page.locator('#tab-edit').click();
    await page.setViewportSize({ width: 390, height: 480 });
    const edit = page.locator('#editorBody [data-edit-field="original"]').first();
    await edit.waitFor();
    await edit.focus();
    await edit.fill('UI09H 키보드 편집·검증');
    assert.equal(await edit.inputValue(), 'UI09H 키보드 편집·검증');
    assert.equal(await edit.evaluate(n => n === document.activeElement), true);
    await measure(page, 'web', 'edit-compact-ime', 390, 'light');

    await page.locator('#tab-export').click();
    const link = page.locator('#downloads a.download-link[download]').first();
    await link.waitFor();
    const event = page.waitForEvent('download');
    await link.click();
    const download = await event;
    assert.match(download.suggestedFilename(), /\.srt$/);
    const stream = await download.createReadStream();
    const bytes = [];
    for await (const chunk of stream) bytes.push(chunk);
    const content = Buffer.concat(bytes).toString('utf8');
    assert.ok(content.includes('-->') && content.length > 10, 'SRT data missing');
    assert.match(await page.locator('#exportDownloadStatus').innerText(), /다운로드 요청됨/);
    assert.doesNotMatch(await page.locator('#exportDownloadStatus').innerText(), /저장 완료/);

    await writeFile(join(output, 'web-matrix.json'), JSON.stringify({
      sourceSha: process.env.GITHUB_SHA || 'local',
      provenance: 'Playwright Chromium; synthetic API/FFmpeg fixture, not a paid API or Android screenshot',
      checks: matrix, checkedFilename: download.suggestedFilename(),
      srtByteCount: Buffer.byteLength(content, 'utf8'),
    }, null, 2) + '\n');
  });
});

test('UI-09-H Android WebView: 61 mock configurations, error/partial and three formats', { skip: !enabled }, async () => {
  await useBrowser(true, async page => {
    await page.evaluate(() => {
      const seed = window.mockNative.jobs.find(job => job.id === 'partial-1');
      window.mockNative.jobs.push(
        { ...seed, id: 'ui09h-running', name: '긴 한글 파일 이름 '.repeat(10) + '.mp4',
          status: 'running', stage: 'transcribing', progress: { ...seed.progress, message: '처리 중 모의 상태' } },
        { ...seed, id: 'ui09h-error', name: '오류 복구 모의 화면.mp4',
          status: 'error', error: '연결 중단 후 저장 구간은 유지됩니다.' },
      );
      window.mockNative.cues['ui09h-running'] = window.mockNative.cues['partial-1'];
      window.mockNative.cues['ui09h-error'] = window.mockNative.cues['partial-1'];
      window.nativeEvent({ type: 'status' });
    });
    await page.waitForFunction(() => document.getElementById('jobsSummary').textContent.includes('전체 4개'));
    assert.match(await page.locator('#jobsSummary').innerText(), /오류 1/);
    await page.locator('#navVideo').click();
    await page.locator('#importSubtitles').click();
    await page.locator('#editorView').waitFor({ state: 'visible' });
    await page.locator('#navResults').click();
    await page.waitForFunction(() => document.getElementById('resultMediaStatus').dataset.state === 'missing');
    assert.equal(await page.locator('#resultPreview').isDisabled(), true);
    assert.equal(await page.locator('#editResult').isEnabled(), true);
    for (const ext of ['srt', 'vtt', 'json']) {
      await page.locator('#exportSection [data-export="' + ext + '"]').click();
      await page.waitForFunction(e => document.getElementById('resultExportStatus').textContent.includes(e.toUpperCase() + ' 파일을 저장했습니다.'), ext);
    }
    assert.deepEqual(await page.evaluate(() => window.mockNative.calls.filter(c => c.method === 'export').slice(-3).map(c => c.params.name.split('.').at(-1))), ['srt', 'vtt', 'json']);
    assert.equal(await page.evaluate(() => window.mockNative.calls.some(c => c.method === 'deleteJob')), false);
    await page.evaluate(() => { window.mockNative.cancelNextExport = true; });
    await page.locator('#exportSection [data-export="srt"]').click();
    await page.waitForFunction(() => document.getElementById('resultExportStatus').textContent.includes('취소했습니다'));

    const views = [
      ['new-task', '#navVideo', '#videoView'],
      ['jobs', '#navJobs', '#jobsView'],
      ['results', '#navResults', '#resultsView'],
      ['settings', '#navSettings', '#settingsView'],
    ];
    const matrix = [];
    await mkdir(output, { recursive: true });
    for (const width of widths) {
      await page.setViewportSize({ width, height: 844 });
      for (const theme of themes) {
        await page.emulateMedia({ colorScheme: theme });
        for (const [screen, nav, panel] of views) {
          await page.locator(nav).click();
          await page.locator(panel).waitFor({ state: 'visible' });
          matrix.push(await measure(page, 'android-webview-mock', screen, width, theme));
          if (width === 390) {
            await page.evaluate(() => window.scrollTo(0, 0));
            await page.screenshot({ path: join(output, 'webview-mock-' + screen + '-390-' + theme + '.png'),
              fullPage: false, animations: 'disabled' });
          }
        }
        await page.locator('#navResults').click();
        await page.locator('#resultJobSelector').selectOption('complete-1');
        await page.waitForFunction(() => document.getElementById('resultName').textContent === '150분 인터뷰 테스트.mp4');
        await page.locator('#editResult').click();
        await page.locator('#editorView .cue.selected textarea').first().waitFor();
        matrix.push(await measure(page, 'android-webview-mock', 'editor', width, theme));
        if (width === 390) {
          await page.evaluate(() => window.scrollTo(0, 0));
          await page.screenshot({ path: join(output, 'webview-mock-editor-390-' + theme + '.png'),
            fullPage: false, animations: 'disabled' });
        }
      }
    }
    assert.equal(matrix.length, 60);
    await page.setViewportSize({ width: 390, height: 480 });
    const input = page.locator('#editorView .cue.selected textarea').first();
    await input.focus();
    await page.keyboard.insertText('통합 QA 입력 검수');
    assert.equal(await input.evaluate(n => n === document.activeElement), true);
    matrix.push(await measure(page, 'android-webview-mock', 'short-ime', 390, 'dark'));
    await writeFile(join(output, 'webview-mock-matrix.json'), JSON.stringify({
      sourceSha: process.env.GITHUB_SHA || 'local',
      provenance: 'Playwright browser with mocked Android Native; NOT an Android emulator screenshot',
      checks: matrix, exportFormats: ['srt', 'vtt', 'json'], userMediaOrApiUsed: false,
    }, null, 2) + '\n');
    assert.equal(matrix.length, 61);
  });
});

test('UI-10-H traces all eight Android screen contracts plus the browser three-tab release freeze', async () => {
  const androidRoot = resolve(root, 'android/app/src/main/java/com/haebi/subtitle');
  const [view, actions, ondevice, live, vosk, protocol, catalog, web, webApp, manifest] = await Promise.all([
    readFile(join(root, 'android/web/index.html'), 'utf8'),
    readFile(join(root, 'android/web/app.js'), 'utf8'),
    readFile(join(androidRoot, 'OnDeviceRecognitionActivity.java'), 'utf8'),
    readFile(join(androidRoot, 'CloudLiveRecognitionActivity.java'), 'utf8'),
    readFile(join(androidRoot, 'OfflineVoskActivity.java'), 'utf8'),
    readFile(join(androidRoot, 'RealtimeTranscriptionProtocol.java'), 'utf8'),
    readFile(join(androidRoot, 'OfflineModelCatalog.java'), 'utf8'),
    readFile(join(root, 'index.html'), 'utf8'),
    readFile(join(root, 'src/app.js'), 'utf8'),
    readFile(join(root, 'assets/play-store/ko-KR/manifest.json'), 'utf8'),
  ]);
  for (const id of ['videoView', 'jobsView', 'resultsView', 'editorView', 'settingsView',
    'jobsSearch', 'jobsQuickFilters', 'jobsSort', 'resultExportStatus', 'settingsConnectionHealth']) {
    assert.equal((view.match(new RegExp('id="' + id + '"', 'g')) || []).length, 1, id);
  }
  assert.match(actions, /function filteredJobsForList\(\)/);
  assert.match(actions, /const saved = result === true \|\| result\?\.saved === true/);
  assert.match(actions, /resultExportInFlight/);
  assert.match(actions, /설정 저장 전|아직 적용되지 않습니다/);
  assert.match(ondevice, /SpeechRecognizer\.isOnDeviceRecognitionAvailable/);
  assert.match(live, /gpt-live-transcribe/);
  assert.match(protocol, /MODEL = "gpt-live-transcribe"/);
  assert.match(vosk, /SHA-256 검사를 통과한 설치 모델/);
  assert.match(catalog, /약 87MB 다운로드|약 42MB 다운로드/);
  for (const id of ['panel-generate', 'panel-edit', 'panel-export', 'exportDownloadStatus']) {
    assert.equal((web.match(new RegExp('id="' + id + '"', 'g')) || []).length, 1, id);
  }
  assert.match(webApp, /다운로드 요청됨 · 실제 저장 여부는 브라우저 다운로드 내역에서 확인/);
  assert.match(web, /꺼져 있으면 현재 페이지의 임시 데이터/);
  assert.equal(JSON.parse(manifest).images.phoneScreenshots.length, 8);
  assert.match(await readFile(join(root, 'AGENTS.md'), 'utf8'), /Play 배포 승인이 아니다/);
});


test('SW-FIX-09 Android navigation clearance follows actual height and short landscape editor reflows', { skip: !enabled }, async () => {
  await useBrowser(true, async page => {
    await page.locator('#navResults').click();
    await page.locator('#resultJobSelector').selectOption('complete-1');
    await page.waitForFunction(() => document.getElementById('resultName').textContent === '150분 인터뷰 테스트.mp4');
    await page.locator('#editResult').click();
    const input = page.locator('#editorView .cue.selected textarea').first();
    await input.waitFor();
    await page.setViewportSize({ width: 320, height: 844 });
    await page.evaluate(() => {
      const nav = document.querySelector('.app-nav');
      nav.style.paddingTop = '64px'; // Deliberately enlarge nav beyond previous fixed padding.
      nav.querySelectorAll('button').forEach(button => { button.style.fontSize = '20px'; });
    });
    await page.waitForFunction(() => {
      const nav = document.querySelector('.app-nav');
      return nav.getBoundingClientRect().height > 112 &&
        parseFloat(getComputedStyle(document.querySelector('main')).paddingBottom) >= nav.getBoundingClientRect().height + 15 &&
        parseFloat(getComputedStyle(document.documentElement).scrollPaddingBottom) >= nav.getBoundingClientRect().height + 11;
    });
    await measure(page, 'android-webview-mock', 'large-labels', 320, 'light');
    await page.evaluate(() => {
      const nav = document.querySelector('.app-nav');
      nav.style.removeProperty('padding-top');
      nav.querySelectorAll('button').forEach(button => button.style.removeProperty('font-size'));
    });
    await input.fill('폴더블 회전 후에도 보존');
    await input.focus();
    await page.setViewportSize({ width: 800, height: 360 });
    await page.waitForFunction(() => getComputedStyle(document.getElementById('editorFeedback')).position === 'static' &&
      getComputedStyle(document.documentElement).scrollPaddingTop === '12px');
    assert.equal(await input.inputValue(), '폴더블 회전 후에도 보존');
    assert.equal(await input.evaluate(n => n === document.activeElement), true);
    await input.evaluate(node => node.scrollIntoView({ block: 'center', inline: 'nearest' }));
    const visible = await input.evaluate(node => {
      const box = node.getBoundingClientRect();
      const nav = document.querySelector('.app-nav').getBoundingClientRect();
      return box.top >= -1 && box.bottom <= nav.top + 1;
    });
    assert.equal(visible, true, 'focused editor remains above navigation in short landscape viewport');
    await measure(page, 'android-webview-mock', 'folded-landscape', 800, 'light');
  });
});

test('SW-FIX-09 wide short web viewport keeps preview and editing controls reachable', { skip: !enabled }, async () => {
  await useBrowser(false, async page => {
    await page.setViewportSize({ width: 1280, height: 360 });
    await page.locator('#tab-edit').click();
    assert.equal(await page.locator('#panel-edit .player-card').evaluate(node => getComputedStyle(node).position), 'static');
    await measure(page, 'web', 'wide-short-edit', 1280, 'light');
    await page.setViewportSize({ width: 1280, height: 844 });
    assert.equal(await page.locator('#panel-edit .player-card').evaluate(node => getComputedStyle(node).position), 'sticky');
    await page.setViewportSize({ width: 320, height: 480 });
    await measure(page, 'web', 'narrow-short-edit', 320, 'dark');
  });
});


test('SW-DESIGN-01 quick filters and result rows use existing authoritative selections', { skip: !enabled }, async () => {
  await useBrowser(true, async page => {
    await page.locator('#navJobs').click();
    const filters = page.locator('#jobsQuickFilters');
    await filters.locator('[data-job-filter="completed"]').click();
    assert.equal(await filters.locator('[data-job-filter="completed"]').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('#jobList .job').count(), 1);
    assert.equal(await page.locator('#jobList .job').getAttribute('data-job-id'), 'complete-1');
    assert.equal(await filters.locator('[aria-pressed="true"]').count(), 1);
    await filters.locator('[data-job-filter="paused"]').click();
    assert.equal(await filters.locator('[aria-pressed="true"]').count(), 1);
    assert.equal(await filters.locator('[data-job-filter="paused"]').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('#jobList .job').getAttribute('data-job-id'), 'partial-1');
    await filters.locator('[data-job-filter="all"]').click();
    assert.equal(await page.locator('#jobList .job').count(), 2);
    await page.locator('#navResults').click();
    const browse = page.locator('#resultBrowse');
    const browseSummary = browse.locator('summary');
    const results = page.locator('#resultQuickList');
    await browse.waitFor({ state: 'visible' });
    assert.equal(await browse.evaluate(node => node.open), false);
    assert.equal(await results.isVisible(), false);
    assert.equal(await page.locator('#resultJobSelector').isVisible(), true);
    assert.ok(await browse.evaluate(node => Boolean(node.compareDocumentPosition(document.querySelector('#resultContent')) & Node.DOCUMENT_POSITION_FOLLOWING)),
      'Quick result navigation precedes selected result actions');
    await browseSummary.focus();
    await browseSummary.press('Enter');
    assert.equal(await browse.evaluate(node => node.open), true);
    assert.match(await page.locator('#resultBrowseHint').innerText(), /결과 2개/);
    await results.locator('[data-result-id="partial-1"]').click();
    await page.waitForFunction(() => document.getElementById('resultJobSelector').value === 'partial-1'
      && !document.getElementById('resultJobSelector').disabled);
    assert.equal(await results.locator('[data-result-id="partial-1"]').getAttribute('aria-pressed'), 'true');
    assert.match(await page.locator('#resultStatus').textContent(), /부분 결과/);
    assert.match(await page.locator('#editResult').textContent(), /자막 보기/);
    await results.locator('[data-result-id="complete-1"]').click();
    await page.waitForFunction(() => document.getElementById('resultJobSelector').value === 'complete-1'
      && !document.getElementById('resultJobSelector').disabled);
    assert.match(await page.locator('#editResult').textContent(), /자막 편집/);
    for (const width of [320, 390, 800]) {
      await page.setViewportSize({ width, height: 844 });
      for (const theme of themes) {
        await page.emulateMedia({ colorScheme: theme });
        await measure(page, 'android-webview-mock', 'design-result-rows', width, theme);
        const rows = await results.locator('button').evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().height));
        assert.ok(rows.length === 2 && rows.every(height => height >= 48));
      }
    }
    await browseSummary.focus();
    await browseSummary.press('Enter');
    assert.equal(await browse.evaluate(node => node.open), false);
    assert.equal(await results.isVisible(), false);
    assert.equal(await page.locator('#resultJobSelector').inputValue(), 'complete-1');

    await page.evaluate(() => {
      const template = window.mockNative.jobs.find(job => job.id === 'complete-1');
      for (const id of ['browse-extra-1', 'browse-extra-2']) {
        window.mockNative.jobs.push({ ...template, id, name: id + '.mp4' });
        window.mockNative.cues[id] = window.mockNative.cues[template.id].map(cue => ({ ...cue }));
      }
      window.nativeEvent({ type: 'status' });
    });
    await page.waitForFunction(() => [...document.querySelector('#resultJobSelector').options]
      .filter(option => option.value).length === 4);
    await browseSummary.click();
    assert.equal(await results.locator('button').count(), 3);
    assert.match(await page.locator('#resultBrowseHint').innerText(), /전체 4개 중 3개/);
    const other = await page.evaluate(() => {
      const quickIds = [...document.querySelectorAll('#resultQuickList button')].map(node => node.dataset.resultId);
      return [...document.querySelector('#resultJobSelector').options]
        .find(option => option.value && !quickIds.includes(option.value))?.value;
    });
    assert.ok(other, 'The full selector reaches results outside the quick list');
    await page.locator('#resultJobSelector').selectOption(other);
    await page.waitForFunction(id => document.querySelector('#resultJobSelector').value === id
      && !document.querySelector('#resultJobSelector').disabled, other);
    assert.equal(await results.locator('[aria-pressed="true"]').getAttribute('data-result-id'), other);
    assert.equal(await page.evaluate(() => window.mockNative.calls.some(c =>
      ['resume','pause','deleteJob','setKey','setReviewRelay','buySubscription'].includes(c.method))), false);
  });
});


test('SW-DESIGN-03 prepared rows keep preflight disclosure, update workload and preserve API-free routes', { skip: !enabled }, async () => {
  await useBrowser(true, async page => {
    await page.locator('#navVideo').click();
    await seedPreparedJob(page);
    const card = page.locator('#preparedJobs .job').first();
    await card.waitFor({ state: 'visible' });
    const notice = card.locator('.job-ready-note');
    const detail = card.locator('.job-inspection');
    const workload = card.locator('.job-workload-detail');
    assert.match(await notice.innerText(), /OpenAI 전송/);
    assert.match(await notice.innerText(), /API 사용 요금은 본인 계정에 청구/);
    assert.match(await notice.innerText(), /재요청/);
    assert.equal(await notice.isVisible(), true);
    assert.equal(await workload.isHidden(), true);
    assert.ok(await notice.evaluate(n => n.getBoundingClientRect().bottom <= n.closest('.job').querySelector('.job-actions').getBoundingClientRect().top + 1), 'cost disclosure precedes start');
    await detail.locator('summary').click();
    assert.match(await workload.innerText(), /예상 처리량.*원본 길이/);
    assert.match(await workload.innerText(), /실제 청구액·잔액·토큰 사용량은 앱에서 확인하지 않습니다/);
    await card.locator('.prepared-editor > summary').click();
    await card.locator('.prepared-settings input[name="translate"]').uncheck();
    await card.getByRole('button', { name: '이 작업에 적용' }).click();
    await page.waitForFunction(() => document.querySelector('#preparedJobs .job-workload-detail')?.textContent.includes('번역 안 함'));
    assert.doesNotMatch(await notice.innerText(), /번역용 자막/);
    assert.match(await workload.innerText(), /번역 안 함/);
    await page.locator('#navJobs').click();
    const running = page.locator('#jobList .job[data-job-id="partial-1"]');
    assert.equal(await running.locator('progress').getAttribute('value'), '12.5');
    assert.equal(await running.locator('.job-progress-label strong').innerText(), '12.5%');
    assert.ok(await running.getByRole('button', { name: '이어하기', exact: true }).isEnabled());
    await page.locator('#navVideo').click();
    await page.evaluate(() => { window.mockNative.hasKey = false; window.nativeEvent({type: 'status'}); });
    await page.waitForFunction(() => document.getElementById('cloudLiveEntryStatus').textContent.includes('연결 필요'));
    assert.equal(await page.locator('#pickVideo').isEnabled(), true);
    assert.equal(await page.locator('#importSubtitles').isEnabled(), true);
    assert.equal(await page.locator('#openOnDevice').isEnabled(), true);
    assert.equal(await card.getByRole('button', {name:'생성 시작',exact:true}).isDisabled(), true);
    assert.equal(await page.evaluate(() => window.mockNative.calls.some(c => ['resume','pause','buySubscription','setKey','setReviewRelay'].includes(c.method))), false);
  });
});


test('SW-DESIGN-04 inline preview flushes edits before opening and rejects missing media', { skip: !enabled }, async () => {
  await useBrowser(true, async page => {
    await page.locator('#navResults').click();
    await page.locator('#resultJobSelector').selectOption('complete-1');
    await page.waitForFunction(() => document.getElementById('resultName').textContent === '150분 인터뷰 테스트.mp4');
    await page.locator('#editResult').click();
    const field = page.locator('#cueList .cue.selected textarea').first();
    await field.fill('저장된 수정 자막을 함께 보기');
    await page.locator('#inlinePreview').click();
    await page.waitForFunction(() => window.mockNative.inlinePreviewJob === 'complete-1');
    const calls = await page.evaluate(() => window.mockNative.calls);
    const opened = calls.findIndex(c => c.method === 'openInlinePreview');
    const saved = calls.findIndex(c => c.method === 'saveCues' && c.params.cues[0].original === '저장된 수정 자막을 함께 보기');
    assert.ok(saved >= 0 && opened > saved);
    assert.equal(calls[opened].params.jobId, 'complete-1');
    assert.deepEqual(Object.keys(calls[opened].params).sort(), ['jobId','positionMs']);
    await field.fill('저장 실패 검증');
    await page.evaluate(() => { window.mockNative.failSave = true; });
    await page.locator('#inlinePreview').click();
    await page.locator('#retrySave').waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => window.mockNative.calls.filter(c => c.method === 'openInlinePreview').length), 1);
    assert.equal(await field.inputValue(), '저장 실패 검증');
    await page.evaluate(() => { window.mockNative.failSave = false; });
    await page.locator('#retrySave').click();
    await page.locator('#navResults').click();
    await page.waitForFunction(() => window.mockNative.inlinePreviewJob === null);
    await page.locator('#navVideo').click();
    await page.locator('#importSubtitles').click();
    await page.waitForFunction(() => !document.getElementById('editorView').hidden && document.getElementById('editorName').textContent.includes('가져온'));
    assert.equal(await page.locator('#inlinePreview').isDisabled(), true);
  });
});
