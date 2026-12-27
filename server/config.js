import path from 'node:path';

// Values are trimmed: a .env edited on Windows can carry a stray \r or spaces.
const env = Object.fromEntries(Object.entries(process.env).map(([k, v]) => [k, (v || '').trim()]));

export const DATA_DIR = path.resolve(env.DATA_DIR || './data');
export const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');
export const CODEX_HOME = path.join(DATA_DIR, 'codex-home');
export const PORT = Number(env.PORT || 3000);

export const MODEL_BASE_URL = (env.MODEL_BASE_URL || '').replace(/\/+$/, '');
export const MODEL_API_KEY = env.MODEL_API_KEY || '';
export const MODEL_NAME = env.MODEL_NAME || '';

export const CODEX_BIN = env.CODEX_BIN || 'codex';
export const MAX_CONCURRENT_RUNS = Number(env.MAX_CONCURRENT_RUNS || 3);
export const TURN_TIMEOUT_MS = Number(env.TURN_TIMEOUT_MIN || 20) * 60_000;
export const MAX_UPLOAD_MB = Number(env.MAX_UPLOAD_MB || 50);
// Largest request body sent to the model API. The exam platform accepted 1.1 MB
// and rejected 2 MB (HTTP 413) when probed, so stay safely below.
export const MODEL_MAX_BODY_BYTES = Number(env.MODEL_MAX_BODY_KB || 1000) * 1000;

export function configProblems() {
  const missing = [];
  if (!MODEL_BASE_URL) missing.push('MODEL_BASE_URL');
  if (!MODEL_API_KEY) missing.push('MODEL_API_KEY');
  if (!MODEL_NAME) missing.push('MODEL_NAME');
  return missing;
}
