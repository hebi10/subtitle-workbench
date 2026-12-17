import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { GoogleAuth, OAuth2Client } from 'google-auth-library';
import { normalizeAudio } from '../review-relay/audio.mjs';
import { openAi } from './ai.mjs';
import { config } from './config.mjs';
import { httpHandler } from './http.mjs';
import { Ledger } from './ledger.mjs';
import { Billing, googleAccount, googlePlay } from './play.mjs';
import { Workbench } from './service.mjs';

async function main() {
  const settings = config(process.env);
  // Do not pass operator secrets to the ffmpeg subprocess.
  delete process.env.SUBTITLE_TIME_OPENAI_KEY;
  delete process.env.SUBTITLE_TIME_DATA_KEY;
  process.umask(0o077);
  if (!existsSync(settings.database)) throw new Error('Missing provisioned ledger.');
  const db = new DatabaseSync(settings.database);
  const ledger = new Ledger(db, settings.key, Date.now, false);
  const play = googlePlay(new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/androidpublisher'] }));
  const billing = new Billing(ledger, play, settings);
  const verify = googleAccount(new OAuth2Client(), settings.audience);
  const ai = openAi({ key: settings.operatorKey, normalize: normalizeAudio, request: fetch });
  const service = new Workbench({ ledger, billing, ai, dailyMinutes: settings.dailyMinutes,
    perAccountMinutes: settings.perAccountMinutes });

  let reconciling = false;
  async function maintain() {
    try { ledger.sweep(); }
    catch { console.error('Subtitle time hold cleanup failed.'); }
    if (reconciling) return;
    reconciling = true;
    try { await billing.reconcile(); }
    catch { console.error('Subtitle time purchase reconciliation failed.'); }
    finally { reconciling = false; }
  }
  await maintain();
  setInterval(maintain, 5 * 60_000).unref();
  const server = createServer(httpHandler({ verify, service }));
  server.maxConnections = 80;
  server.headersTimeout = 5000;
  server.requestTimeout = 90_000;
  server.listen(settings.port, '127.0.0.1');
}

main().catch(() => {
  console.error('Subtitle time startup failed. Check configuration and storage.');
  process.exitCode = 1;
});
