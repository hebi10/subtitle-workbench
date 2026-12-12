import test from 'node:test';
import assert from 'node:assert/strict';
import { canPresentPlayUpdate, playUpdateActionLabel } from '../web/play-update-policy.js';

const idle = { ready: true, visible: true, view: 'video', blocking: false, input: false };

test('a ready video screen can present an update', () => {
  assert.equal(canPresentPlayUpdate(idle), true);
  assert.equal(canPresentPlayUpdate({ ...idle, view: 'jobs' }), true);
});
test('editing, focused inputs, imports and inactive views take priority', () => {
  assert.equal(canPresentPlayUpdate({ ...idle, view: 'editor' }), false);
  assert.equal(canPresentPlayUpdate({ ...idle, input: true }), false);
  assert.equal(canPresentPlayUpdate({ ...idle, blocking: true }), false);
  assert.equal(canPresentPlayUpdate({ ...idle, visible: false }), false);
  assert.equal(canPresentPlayUpdate({ ...idle, ready: false }), false);
});
test('Play choices map to fixed Korean action labels', () => {
  assert.equal(playUpdateActionLabel('download'), '업데이트');
  assert.equal(playUpdateActionLabel('store'), 'Google Play에서 열기');
  assert.equal(playUpdateActionLabel('install'), '재시작 후 설치');
  assert.equal(playUpdateActionLabel('invalid'), '');
});
