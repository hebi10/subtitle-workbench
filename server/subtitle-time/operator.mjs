import { closeSync, existsSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { storage } from './config.mjs';
import { Ledger } from './ledger.mjs';
import { check, fields, validateId } from './policy.mjs';

async function operator(action) {
  check(action === 'init' || action === 'compensate');
  const { database, key } = storage(process.env);
  process.umask(0o077);
  if (action === 'init') closeSync(openSync(database, 'wx', 0o600));
  else check(existsSync(database));
  const db = new DatabaseSync(database);
  try {
    const ledger = new Ledger(db, key, Date.now, action === 'init');
    if (action === 'init') return 'Ledger initialized.';
    let input = '';
    for await (const chunk of process.stdin) {
      input += chunk;
      check(input.length <= 1024);
    }
    const data = JSON.parse(input);
    fields(data, ['accountId', 'jobId', 'ticket']);
    validateId(data.jobId);
    check(typeof data.accountId === 'string' && /^[a-f0-9]{64}$/.test(data.accountId));
    return ledger.compensate(data.accountId, data.jobId, data.ticket) ? 'Adjustment recorded.' : 'Already recorded.';
  } finally {
    db.close();
  }
}

operator(process.argv[2]).then(message => console.log(message)).catch(() => {
  console.error('Operation rejected. Check the command, ledger, key and input.');
  process.exitCode = 1;
});
