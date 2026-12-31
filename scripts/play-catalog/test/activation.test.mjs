import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activationProof } from '../activation.mjs';

test('require payment evidence and three successful jobs from the latest matching main run', () => {
  const sha = 'a'.repeat(40);
  const record = {sha, package:'com.haebi.subtitle', record:'QA-123', googleSignIn:'passed',
    licensePurchase:'passed', reconciliation:'passed', openAi:'passed'};
  const run = {id:80,run_number:8,run_attempt:2,head_sha:sha,head_branch:'main',event:'push',
    path:'.github/workflows/verify.yml',status:'completed',conclusion:'success'};
  const jobs = ['Web unit and UI tests','Android unit, lint and debug APK','Time credits on the Firestore emulator']
    .map(name => ({name,head_sha:sha,status:'completed',conclusion:'success'}));
  const read = path => path === 'commits/main' ? {sha} : path.includes('/attempts/2/jobs') ?
    {jobs} : {workflow_runs:[run]};
  assert.equal(activationProof(sha,record,read),true);
  for (const changes of [{sha:'b'.repeat(40)},{record:''},{licensePurchase:'pending'},{reconciliation:null}])
    assert.equal(activationProof(sha,{...record,...changes},read),false);
  jobs.pop();
  assert.equal(activationProof(sha,record,read),false);
  run.conclusion = 'failure';
  assert.equal(activationProof(sha,record,read),false);
});
