// Node 24, protected GitHub Linux runner. Only read the Play-signed internal release.
import { execFile } from 'node:child_process';
import { readdir, writeFile } from 'node:fs/promises';
import { posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const packageName = 'com.haebi.subtitle';

class SigningError extends Error {}

function requireValue(ok, code) {
  if (!ok) throw new SigningError(code);
}

function certificateHash(value) {
  requireValue(typeof value === 'string', 'LIST_CERTIFICATE');
  if (/^(?:[\da-f]{64}|(?:[\da-f]{2}:){31}[\da-f]{2})$/i.test(value)) {
    return value.replaceAll(':', '').toLowerCase();
  }
  const canonical = value.replaceAll('+', '-').replaceAll('/', '_').replace(/=$/, '');
  const bytes = Buffer.from(canonical, 'base64url');
  requireValue(bytes.length === 32 && bytes.toString('base64url') === canonical, 'LIST_CERTIFICATE');
  return bytes.toString('hex');
}

function selectApk(data) {
  const groups = data?.generatedApks;
  requireValue(!data?.error && Array.isArray(groups) && groups.length === 1, 'LIST_SIGNING_KEY');
  const group = groups[0];
  const hash = certificateHash(group?.certificateSha256Hash);
  // The main split of the base module has an empty (often omitted) splitId.
  const base = group.generatedSplitApks?.find(row => row?.moduleName === 'base' &&
    (row.splitId === '' || row.splitId === undefined));
  const id = (base ?? group.generatedUniversalApk)?.downloadId;
  requireValue(typeof id === 'string' && /^[A-Za-z0-9_+-][A-Za-z0-9_.+=/-]*$/.test(id), 'LIST_NO_APK');
  return { hash, id };
}

function fingerprints(stdout, expected) {
  // Android 17 apksigner can print two hybrid certificates before the base
  // signer. Never pair hashes from different certificates or a source stamp.
  const certs = new Map();
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^(.+) certificate SHA-(1|256) digest: (.*)$/.exec(line);
    if (!match) continue;
    const [, name, algorithm, digest] = match;
    if (/^Source Stamp Signer:?$/.test(name)) continue;
    const cert = certs.get(name) ?? {};
    requireValue(!cert[algorithm] && /^[\da-f]+$/i.test(digest) &&
      digest.length === (algorithm === '1' ? 40 : 64), 'SIGNER_INVALID');
    cert[algorithm] = digest.toLowerCase();
    certs.set(name, cert);
  }
  let base;
  const hybrid = new Map();
  for (const [name, cert] of certs) {
    requireValue(cert[1] && cert[256], 'SIGNER_INVALID');
    if (/^(?:Signer #1|(?:V(?:1|2|3\.0) )?Signer:)$/.test(name)) {
      requireValue(!base, 'SIGNER_INVALID');
      base = cert;
    } else {
      const label = /^V3\.2 Hybrid (Classical|PQC) Signer: \(minSdkVersion=\d+(?: \(dev release=true\))?, maxSdkVersion=\d+\)$/.exec(name);
      requireValue(label && !hybrid.has(label[1]), 'SIGNER_INVALID');
      hybrid.set(label[1], name.slice(name.indexOf(':')));
    }
  }
  requireValue(base && hybrid.get('Classical') === hybrid.get('PQC'), 'SIGNER_INVALID');
  requireValue(base[256] === expected, 'CERTIFICATE_MISMATCH');
  const format = hex => hex.toUpperCase().match(/../g).join(':');
  return { sha1: format(base[1]), sha256: format(expected) };
}

export async function signing(args, {
  token, temp, sdk, reference, inspect = promisify(execFile), request = fetch, list = readdir, write = writeFile, run = promisify(execFile),
} = {}) {
  const [version, purpose] = args;
  requireValue(args.length === 2 && /^[1-9][0-9]{0,9}$/.test(version) &&
    Number(version) <= 2100000000 && ['reference','deployed'].includes(purpose), 'INVALID_ARGUMENTS');
  const expected = (reference || '').replaceAll(':','').toLowerCase();
  requireValue(purpose !== 'deployed' || /^[0-9a-f]{64}$/.test(expected), 'REFERENCE_REQUIRED');
  const endpoint = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/' + packageName +
    '/generatedApks/' + version;
  requireValue(typeof token === 'string' && token.length && !/\s/.test(token), 'AUTH_REQUIRED');
  requireValue([temp, sdk].every(dir => typeof dir === 'string' && posix.isAbsolute(dir) &&
    dir !== '/' && posix.normalize(dir) === dir), 'RUNNER_REQUIRED');

  let stage = 'SDK';
  async function get(url) {
    const response = await request(url, {
      method: 'GET', headers: { Authorization: 'Bearer ' + token, 'Accept-Encoding': 'identity' },
      redirect: 'error', signal: AbortSignal.timeout(120_000),
    });
    const status = response.status;
    requireValue(Number.isInteger(status) && status >= 100 && status <= 599, stage + '_FAILED');
    requireValue(status === 200, stage + '_HTTP_' + status);
    return response;
  }

  try {
    const tools = posix.join(sdk, 'build-tools');
    const [latest] = (await list(tools)).filter(v => /^\d+\.\d+\.\d+$/.test(v))
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
    requireValue(latest, 'NO_APKSIGNER');
    const apksigner = posix.join(tools, latest, 'apksigner');
    const path = posix.join(temp, 'subtitle-play-' + version + '.apk');

    stage = 'LIST';
    const metadata = await get(endpoint);
    const { id, hash } = selectApk(await metadata.json());
    stage = 'DOWNLOAD';
    const response = await get(endpoint + '/downloads/' + encodeURIComponent(id) + ':download?alt=media');
    const apk = Buffer.from(await response.arrayBuffer());
    requireValue(apk.length > 4 && apk.readUInt32LE(0) === 0x04034b50, 'DOWNLOAD_INVALID_APK');
    stage = 'WRITE';
    await write(path, apk, { flag: 'wx', mode: 0o600 });
    stage = 'VERIFY';
    const { stdout } = await run(apksigner, ['verify', '--print-certs', path], {
      shell: false, timeout: 120_000, encoding: 'utf8',
      env: { PATH: process.env.PATH, JAVA_HOME: process.env.JAVA_HOME, LANG: 'C' },
    });
    const cert = fingerprints(stdout, hash);
    requireValue(purpose !== 'deployed' || expected === hash, 'REFERENCE_MISMATCH');
    stage = 'MANIFEST';
    const manifest = await inspect(posix.join(tools, latest, 'aapt'), ['dump', 'badging', path], {
      shell: false, timeout: 30000, encoding: 'utf8', env: {PATH: process.env.PATH, LANG: 'C'},
    });
    const match = /^package: name='([^']+)' versionCode='([0-9]+)'/m.exec(manifest.stdout);
    requireValue(match && match[1] === packageName && match[2] === version, 'MANIFEST_MISMATCH');
    return {packageName, versionCode:Number(version), purpose, ...cert};
  } catch (error) {
    if (error instanceof SigningError) throw error;
    throw new SigningError(stage + '_FAILED');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await signing(process.argv.slice(2), {
      reference: process.env.PLAY_SIGNING_SHA256, token: process.env.PLAY_ACCESS_TOKEN, temp: process.env.RUNNER_TEMP,
      sdk: process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT,
    });
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error instanceof SigningError ? error.message : 'SIGNING_FAILED');
    process.exitCode = 1;
  }
}
