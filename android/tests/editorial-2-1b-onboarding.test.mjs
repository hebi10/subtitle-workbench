import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));

test('first use offers media entry without a blocking guide', async () => {
  const html = await readFile(join(root, 'android/web/index.html'), 'utf8');
  const video = html.slice(html.indexOf('<section id="videoView"'), html.indexOf('<section id="jobsView"'));
  assert.match(video, /id="pickVideo"/);
  assert.match(video, /id="pickSourceFile"/);
  assert.match(video, /id="importSubtitles"/);
  assert.ok(video.indexOf('id="pickVideo"') < video.indexOf('id="pickSourceFile"'));
  assert.ok(video.indexOf('id="pickVideo"') < video.indexOf('id="importSubtitles"'));
  assert.doesNotMatch(video, /id="(?:firstRunGuide|sourceChoices)"/);
  assert.match(html, /id="navJobs"[^>]*aria-controls="jobsView"/);
  for (const id of ['openOnDevice', 'openCloudLive', 'openOfflineModel', 'navResults', 'navSettings']) {
    assert.match(html, new RegExp('id="' + id + '"'));
  }
});

test('SW-FIX-08 distinguishes paid API, locally processed work, and existing subtitle import', async () => {
  const [html, js] = await Promise.all([readFile(join(root, 'android/web/index.html'), 'utf8'), readFile(join(root, 'android/web/app.js'), 'utf8')]);
  assert.match(html, /API[^.<>]*(?:요금|비용|사용료)/);
  assert.match(html, /앱 광고 제거 구독에는 API 비용이 포함되지 않습니다/);
  assert.match(html, /id="importSubtitles"/);
  assert.match(js, /describeApiWorkload\(\{/);
  assert.match(js, /실제 청구액·잔액·토큰 사용량은 앱에서 확인하지 않습니다/);
});
