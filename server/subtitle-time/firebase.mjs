import { access, constants } from 'node:fs/promises';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { onRequest } from 'firebase-functions/v2/https';
import { GoogleAuth, Impersonated, OAuth2Client } from 'google-auth-library';
import { normalizeAudio } from '../review-relay/audio.mjs';
import { openAi } from './ai.mjs';
import { firebaseConfig } from './config.mjs';
import { FirestoreLedger } from './firestore-ledger.mjs';
import { httpHandler } from './http.mjs';
import { Billing, googleAccount, googlePlay } from './play.mjs';
import { Workbench } from './service.mjs';
import { check } from './policy.mjs';

const region = 'asia-northeast3';
const options = { region, minInstances: 0, maxInstances: 2, concurrency: 8,
  timeoutSeconds: 300, memory: '512MiB', cors: false };
const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
const settings = firebaseConfig(process.env);
delete process.env.SUBTITLE_TIME_DATA_KEY;
const db = getFirestore(initializeApp({ projectId: settings.projectId }));
let initialization;

async function prepare() {
  const ledger = await new FirestoreLedger(db, settings.key).initialize(settings.allowTest);
  const publisher = new Impersonated({
    sourceClient: await auth.getClient(),
    targetPrincipal: 'subtitle-play-test@' + settings.projectId + '.iam.gserviceaccount.com',
    targetScopes: ['https://www.googleapis.com/auth/androidpublisher'],
    lifetime: 900,
  });
  const billing = new Billing(ledger, googlePlay(publisher), settings);
  return { ledger, billing };
}

function backend() {
  initialization ??= prepare().catch(error => { initialization = undefined; throw error; });
  return initialization;
}

// Read the operator key after authentication, never in the scheduled sweep.
let cached;
async function provider() {
  if (cached && Date.now() < cached.until) return cached.ai;
  try {
    await access('/usr/bin/ffmpeg', constants.X_OK);
    const { data } = await auth.request({
      url: 'https://secretmanager.googleapis.com/v1/projects/' + settings.projectId +
        '/secrets/subtitle-time-test-openai-key/versions/latest:access',
      timeout: 5000, retry: false, maxRedirects: 0,
    });
    const key = Buffer.from(data.payload.data, 'base64').toString('utf8').trim();
    check(/^sk-[\x21-\x7e]{16,}$/.test(key), 'UNAVAILABLE', 503);
    const normalize = (file, seconds, signal) =>
      normalizeAudio(file, seconds, signal, { ffmpeg: '/usr/bin/ffmpeg' });
    const ai = openAi({ key, normalize, request: fetch });
    cached = { ai, until: Date.now() + 60_000 };
    return ai;
  } catch {
    cached = undefined;
    return undefined;
  }
}

async function requireProvider() {
  const ai = await provider();
  check(ai, 'UNAVAILABLE', 503);
  return ai;
}

let service;
const handler = httpHandler({
  verify: googleAccount(new OAuth2Client(), settings.audience),
  service: {
    async run(...args) {
      const { ledger, billing } = await backend();
      service ??= new Workbench({
        ledger,
        billing: {
          ready: async () => await billing.ready() && !!await provider(),
          purchase: (owner, receipt) => billing.purchase(owner, receipt),
        },
        ai: {
          file: async (...params) => (await requireProvider()).file(...params),
          text: async (...params) => (await requireProvider()).text(...params),
        },
        dailyMinutes: settings.dailyMinutes, perAccountMinutes: settings.perAccountMinutes,
      });
      return service.run(...args);
    },
  },
});

export const subtitleTime = onRequest(options, handler);

// Separate IAM-only endpoint. The scheduler invokes it using its own OIDC identity.
export const subtitleMaintenance = onRequest({ ...options, invoker: 'private', maxInstances: 1, concurrency: 1 },
  async (req, res) => {
    if (req.method === 'GET' && req.url === '/ready') {
      const decoder = await access('/usr/bin/ffmpeg', constants.X_OK).then(() => true, () => false);
      const active = await backend().catch(() => null);
      const synced = active ? await active.billing.ready().catch(() => false) : false;
      return res.json({ decoder, ledger: !!active, synced, provider: !!await provider() });
    }
    if (req.method !== 'POST' || req.url !== '/') return res.sendStatus(404);
    let stage = 'ledger';
    try {
      const { ledger, billing } = await backend();
      await ledger.sweep();
      stage = 'play';
      await billing.reconcile();
      return res.sendStatus(204);
    } catch (error) {
      return res.status(503).json({ error: 'MAINTENANCE_UNAVAILABLE', stage,
        diagnostic: stage === 'play' ? error?.diagnostic : undefined });
    }
  });
