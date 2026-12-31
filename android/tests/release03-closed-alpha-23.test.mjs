import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const root = process.cwd();

test('RELEASE-03 only the exact main subject selects existing internal code 23 for alpha', async () => {
  const workflow = await readFile(join(root, '.github/workflows/play-internal.yml'), 'utf8');
  const subject = "release: RELEASE-03 promote verified internal 23 to closed alpha [promote-existing-23]";
  assert.ok(workflow.includes("if [[ \"$title\" == 'release: RELEASE-03 promote verified internal 23 to closed alpha [promote-existing-23]' ]]; then"));
  const section = workflow.slice(workflow.indexOf("if [[ \"$title\" == 'release: RELEASE-03 promote verified internal 23 to closed alpha [promote-existing-23]' ]]; then"));
  assert.ok(section.includes("echo 'mode=promote' >> \"$GITHUB_OUTPUT\""));
  assert.ok(section.includes("echo 'target=alpha' >> \"$GITHUB_OUTPUT\""));
  assert.ok(section.includes("echo 'promotion_code=23' >> \"$GITHUB_OUTPUT\""));
  assert.ok(section.includes('exit 0'));
  assert.ok(section.indexOf("echo 'promotion_code=23'") < section.indexOf('exit 0'));
  assert.ok(section.indexOf("if [[ \"$title\" == 'fix(play") > section.indexOf('exit 0'));
});

test('RELEASE-03 promotion must not allocate, sign or upload a fresh AAB', async () => {
  const workflow = await readFile(join(root, '.github/workflows/play-internal.yml'), 'utf8');
  const selected = 'needs.source.outputs.mode';
  const sections = workflow.split(/^      - name: /m).slice(1);
  function step(prefix) {
    const matches = sections.filter(section => section.startsWith(prefix));
    assert.equal(matches.length, 1, prefix);
    return matches[0];
  }
  function condition(prefix) {
    const lines = step(prefix).split('\n').filter(line => line.startsWith('        if: '));
    assert.equal(lines.length, 1, prefix);
    return lines[0].trim();
  }
  const buildOnly = "if: " + selected + " == 'build' || " + selected + " == 'deploy'";
  for (const protectedStep of [
    'Install SDK 36',
    'Resolve release dependencies without signing or Play credentials',
    'Verify original upload key and prepare private signing file',
    'Build signed release with the allocated versionCode',
    'Verify AAB signature against original upload certificate',
    'Preserve signed AAB',
  ]) {
    assert.equal(condition(protectedStep), buildOnly, protectedStep);
  }
  const warm = step('Resolve release dependencies');
  assert.ok(warm.includes('python3 ../scripts/release/warm_dependencies.py'));
  assert.doesNotMatch(warm, /bundleRelease|secrets\.|publisher\.py/);
  for (const later of ['Verify original upload key', 'Allocate version above', 'Build signed release']) {
    assert.ok(sections.indexOf(warm) < sections.indexOf(step(later)), later);
  }
  for (const action of ['Allocate version above', 'Submit internal release']) {
    assert.equal(condition(action), "if: " + selected + " == 'deploy'", action);
  }
  assert.ok(workflow.includes("if: (" + selected + " == 'deploy' && needs.source.outputs.target == 'alpha') || " + selected + " == 'promote'"));
  assert.ok(workflow.includes("run: python3 scripts/release/publisher.py --report output/play-promotion.json promote --version-code \"$VERSION_CODE\" --track alpha"));
});
