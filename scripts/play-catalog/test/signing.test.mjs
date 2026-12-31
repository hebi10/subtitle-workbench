import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signing } from '../signing.mjs';

const endpoint = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.haebi.subtitle/generatedApks/32';
const hash = 'ab'.repeat(32);
const stdout = [
  'Signer #1 certificate DN: CN=private',
  'Signer #1 certificate SHA-256 digest: ' + hash,
  'Signer #1 certificate SHA-1 digest: ' + 'ef'.repeat(20),
  'Source Stamp Signer certificate SHA-1 digest: ' + '01'.repeat(20),
].join('\n');

function fixture() {
  const play = {
    async inspect() { return {stdout: "package: name='com.haebi.subtitle' versionCode='32'"}; },
    token: 'fixture', temp: '/runner/_temp', sdk: '/sdk', calls: [], writes: [], commands: [],
    groups: [{
      certificateSha256Hash: hash.toUpperCase(),
      generatedSplitApks: [
        { moduleName: 'base', splitId: 'config.ko', downloadId: 'lang' },
        { moduleName: 'extra', splitId: '', downloadId: 'extra' },
        { moduleName: 'base', downloadId: 'base-id=' },
      ],
      generatedUniversalApk: { downloadId: 'universal' },
    }],
    async list() { return ['35.0.0', '37.0.0-rc1', '36.0.0']; },
    async request(url, options) {
      play.calls.push({ url, ...options });
      if (url === endpoint) return Response.json({ generatedApks: play.groups });
      return new Response(Uint8Array.of(80, 75, 3, 4, 1));
    },
    async write(path, bytes, options) { play.writes.push({ path, options, size: bytes.length }); },
    async run(command, args, options) {
      play.commands.push({ command, args, options });
      return { stdout, stderr: 'private' };
    },
  };
  return play;
}

test('only the requested release and one base master are read, only verified fingerprints are returned', async () => {
  const play = fixture();
  assert.deepEqual(await signing(['32','reference'], play), {
    packageName:'com.haebi.subtitle', versionCode:32, purpose:'reference',
    sha1: 'EF:'.repeat(19) + 'EF', sha256: 'AB:'.repeat(31) + 'AB',
  });
  assert.deepEqual(play.calls.map(c => c.url), [endpoint, endpoint + '/downloads/base-id%3D:download?alt=media']);
  for (const call of play.calls) {
    assert.equal(call.method, 'GET');
    assert.equal(call.redirect, 'error');
    assert.equal(call.headers.Authorization, 'Bearer fixture');
    assert.equal(call.body, undefined);
    assert.ok(call.signal instanceof AbortSignal);
  }
  const path = '/runner/_temp/subtitle-play-32.apk';
  assert.deepEqual(play.writes, [{ path, options: { flag: 'wx', mode: 0o600 }, size: 5 }]);
  assert.equal(play.commands.length, 1);
  const [command] = play.commands;
  assert.equal(command.command, '/sdk/build-tools/36.0.0/apksigner');
  assert.deepEqual(command.args, ['verify', '--print-certs', path]);
  assert.equal(command.options.shell, false);
  assert.equal(command.options.env.PLAY_ACCESS_TOKEN, undefined);
});

const pair = (name, sha256, sha1) => [
  name + ' certificate SHA-256 digest: ' + sha256,
  name + ' certificate SHA-1 digest: ' + sha1,
].join('\n');
const primary = pair('V3.0 Signer:', hash, 'ef'.repeat(20));
const range = ': (minSdkVersion=37, maxSdkVersion=2147483647)';
const classical = pair('V3.2 Hybrid Classical Signer' + range, '34'.repeat(32), '56'.repeat(20));
const pqc = pair('V3.2 Hybrid PQC Signer' + range, '78'.repeat(32), '90'.repeat(20));
const verified = text => signing(['32','reference'], { ...fixture(), run: async () => ({ stdout: text }) });

test('Android 17 certificate labels keep the Play-matched base signer and ignore source stamps', async () => {
  const expected = await verified(stdout);
  for (const prefix of ['V1 Signer:', 'V2 Signer:', 'V3.0 Signer:', 'Signer:']) {
    assert.deepEqual(await verified(primary.replaceAll('V3.0 Signer:', prefix)), expected);
  }
  const stamp = pair('Source Stamp Signer:', '01'.repeat(32), '23'.repeat(20));
  assert.deepEqual(await verified([classical, pqc, primary, stamp].join('\n')), expected);
});

test('incomplete, ambiguous, rotated, or mismatched signers never supply a fallback fingerprint', async () => {
  for (const signer of [
    classical, [classical, pqc.split('\n')[0]].join('\n'),
    [classical, pqc.replace('=37,', '=38,')].join('\n'),
    primary, primary.replaceAll('V3.0 Signer:', 'V2 Signer:'),
    primary.replaceAll('V3.0 Signer:', 'V3.1 Signer' + range),
    primary.replaceAll('V3.0 Signer:', 'V2 Signer #2:'),
  ]) {
    await assert.rejects(verified(primary + '\n' + signer), { message: 'SIGNER_INVALID' });
  }
  await assert.rejects(verified([classical.replace('34'.repeat(32), hash), pqc,
    primary.replace(hash, '12'.repeat(32))].join('\n')), { message: 'CERTIFICATE_MISMATCH' });
});

test('universal is the fallback, and a binary certificate hash also has to match', async () => {
  const play = fixture();
  play.groups[0].generatedSplitApks.pop();
  play.groups[0].certificateSha256Hash = Buffer.from(hash, 'hex').toString('base64');
  assert.equal((await signing(['32','reference'], play)).sha256, 'AB:'.repeat(31) + 'AB');
  assert.deepEqual(play.calls.map(c => c.url), [endpoint, endpoint + '/downloads/universal:download?alt=media']);
});

test('invalid runner settings, credentials and CLI arguments stop before Play access', async () => {
  const play = fixture();
  await assert.rejects(signing(['31'], play), /INVALID_ARGUMENTS/);
  await assert.rejects(signing(['32','reference'], { ...play, token: '' }), /AUTH_REQUIRED/);
  await assert.rejects(signing(['32','reference'], { ...play, temp: '../elsewhere' }), /RUNNER_REQUIRED/);
  await assert.rejects(signing(['32','reference'], { ...play, list: async () => [] }), /NO_APKSIGNER/);
  assert.equal(play.calls.length, 0);
});

test('missing or multiple signing keys, invalid hashes and non-master splits cannot trigger a download', async () => {
  for (const groups of [
    [], [{ certificateSha256Hash: hash }, { certificateSha256Hash: '12'.repeat(32) }],
    [{ certificateSha256Hash: 'private', generatedUniversalApk: { downloadId: 'id' } }],
    [{ certificateSha256Hash: hash, generatedSplitApks: [{ moduleName: 'base', splitId: 'config.en', downloadId: 'en' }] }],
    [{ certificateSha256Hash: hash, generatedUniversalApk: { downloadId: '../private?x=' } }],
  ]) {
    const play = fixture();
    play.groups = groups;
    await assert.rejects(signing(['32','reference'], play), { message: /^LIST_(SIGNING_KEY|CERTIFICATE|NO_APK)$/ });
    assert.equal(play.calls.length, 1);
    assert.equal(play.writes.length, 0);
  }
});

test('HTTP, write and verification failures expose only stage codes', async () => {
  const failure = async () => { throw Error('private'); };
  const denied = new Response('private', { status: 403 });
  const play = fixture();
  for (const [overrides, message] of [
    [{ request: failure }, 'LIST_FAILED'],
    [{ request: async () => denied }, 'LIST_HTTP_403'],
    [{ request: (url, options) => url === endpoint ? play.request(url, options) : denied }, 'DOWNLOAD_HTTP_403'],
    [{ request: (url, options) => url === endpoint ? play.request(url, options) : new Response('private') }, 'DOWNLOAD_INVALID_APK'],
    [{ write: failure }, 'WRITE_FAILED'],
    [{ run: failure }, 'VERIFY_FAILED'],
    [{ run: async () => ({ stdout: stdout.replace(hash, '12'.repeat(32)) }) }, 'CERTIFICATE_MISMATCH'],
    [{ run: async () => ({ stdout: stdout + '\nSigner #2 certificate SHA-256 digest: ' + hash }) }, 'SIGNER_INVALID'],
    [{ run: async () => ({ stdout: stdout + '\n' + stdout }) }, 'SIGNER_INVALID'],
    [{ run: async () => ({ stdout: 'private' }) }, 'SIGNER_INVALID'],
  ]) {
    await assert.rejects(signing(['32','reference'], { ...play, ...overrides }), { message });
  }
  assert.equal(play.commands.length, 0);
});

test('separate deployed version, manifest and trusted reference', async () => {
  const play = fixture();
  const config = {...play, reference:hash,
    request: async (url, opts) => play.request(url.replace('/33','/32'), opts),
    inspect: async () => ({stdout:"package: name='com.haebi.subtitle' versionCode='33'"})};
  const result = await signing(['33','deployed'], config);
  assert.equal(result.versionCode,33);
  assert.match(play.writes[0].path,/subtitle-play-33.apk$/);
  await assert.rejects(signing(['33','deployed'],{...config,reference:'00'.repeat(32)}), /REFERENCE_MISMATCH/);
  await assert.rejects(signing(['33','deployed'],{...config,inspect:play.inspect}), /MANIFEST_MISMATCH/);
  await assert.rejects(signing(['33','deployed'],play), /REFERENCE_REQUIRED/);
  await assert.rejects(signing([],play), /INVALID_ARGUMENTS/);
});
