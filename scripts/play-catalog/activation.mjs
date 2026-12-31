import { execFileSync } from 'node:child_process';

const required = ['Time credits on the Firestore emulator', 'Web unit and UI tests', 'Android unit, lint and debug APK'];

export function activationProof(sha, evidence, read) {
  if (!/^[0-9a-f]{40}$/.test(sha) || evidence?.sha !== sha || evidence?.package !== 'com.haebi.subtitle' ||
      !['googleSignIn','licensePurchase','reconciliation','openAi'].every(key => evidence[key] === 'passed') ||
      !/^QA-[0-9]{1,12}$/.test(evidence?.record || '')) return false;
  if (read('commits/main').sha !== sha) return false;
  const runs = read('actions/workflows/verify.yml/runs?branch=main&event=push&head_sha=' + sha + '&per_page=100');
  const [latest] = runs.workflow_runs.filter(r => r.head_sha === sha && r.head_branch === 'main' &&
    r.event === 'push' && r.path === '.github/workflows/verify.yml')
    .sort((a,b) => b.run_number - a.run_number || b.run_attempt - a.run_attempt);
  if (!latest || latest.status !== 'completed' || latest.conclusion !== 'success') return false;
  const attempt = 'actions/runs/' + latest.id + '/attempts/' + latest.run_attempt;
  const { jobs } = read(attempt + '/jobs?per_page=100');
  return required.every(name => jobs.some(j => j.name === name && j.head_sha === sha &&
    j.status === 'completed' && j.conclusion === 'success'));
}

export function currentProof() {
  const read = path => JSON.parse(execFileSync('gh', ['api', 'repos/hebi10/subtitle-workbench/' + path], {
    timeout: 15000, encoding: 'utf8', stdio: ['ignore','pipe','ignore'],
    env: { PATH: process.env.PATH, GH_TOKEN: process.env.GH_TOKEN, HOME: process.env.HOME },
  }));
  try {
    return activationProof(process.env.GITHUB_SHA, JSON.parse(process.env.KR_ACTIVATION_EVIDENCE), read);
  } catch {
    return false;
  }
}
