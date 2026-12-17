import { isAbsolute } from 'node:path';

function requireSetting(ok) {
  if (!ok) throw new Error('Subtitle time configuration is incomplete or invalid.');
}

function positive(value) {
  const number = Number(value);
  requireSetting(Number.isSafeInteger(number) && number > 0 && number <= 100_000_000);
  return number;
}

export function storage(env) {
  const database = env.SUBTITLE_TIME_DB;
  const encoded = env.SUBTITLE_TIME_DATA_KEY;
  requireSetting(database && isAbsolute(database) && encoded);
  const key = Buffer.from(encoded, 'base64');
  requireSetting(key.length === 32 && key.toString('base64') === encoded);
  return { database, key };
}

export function config(env) {
  requireSetting(env.SUBTITLE_TIME_ENABLED === 'true');
  requireSetting([undefined, 'true', 'false'].includes(env.SUBTITLE_TIME_ALLOW_TEST));
  const audience = env.SW_TIME_CLIENT_ID;
  const operatorKey = env.SUBTITLE_TIME_OPENAI_KEY;
  requireSetting(/^[0-9]+-[a-z0-9_-]+\.apps\.googleusercontent\.com$/i.test(audience));
  requireSetting(operatorKey && !/\s/.test(operatorKey));
  const port = positive(env.PORT || 8080);
  requireSetting(port <= 65535);
  return {
    ...storage(env), audience, operatorKey, port,
    dailyMinutes: positive(env.SUBTITLE_TIME_DAILY_MINUTES),
    perAccountMinutes: positive(env.SUBTITLE_TIME_ACCOUNT_MINUTES),
    allowTest: env.SUBTITLE_TIME_ALLOW_TEST === 'true',
  };
}
