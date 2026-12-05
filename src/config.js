import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const list = (v, def = '') => String(v ?? def).split(',').map((s) => s.trim()).filter(Boolean);
const bool = (v, def) => (v === undefined || v === '' ? def : /^(1|true|yes|si|sí|on)$/i.test(String(v).trim()));
const num = (v, def) => {
  if (v === undefined || v === '') return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
};
const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

export function loadConfig(env = process.env) {
  return {
    botName: env.BOT_NAME || 'Jepa Bot',
    prefixes: list(env.PREFIXES, '.,!,/,#'),
    owners: list(env.OWNER_NUMBERS).map((n) => n.replace(/\D/g, '')).filter(Boolean),
    packName: env.PACK_NAME || 'Jepa Bot',
    packAuthor: env.PACK_AUTHOR || 'Josue Epa',
    channel: String(env.CHANNEL || '').trim(),
    pairingNumber: String(env.PAIRING_NUMBER || '').replace(/\D/g, ''),
    authDir: path.resolve(env.AUTH_DIR || 'auth'),
    dataDir: path.resolve(env.DATA_DIR || 'data'),
    sharedNumber: bool(env.SHARED_NUMBER, false),
    publicGroups: bool(env.PUBLIC_GROUPS, true),
    groupGreeting: bool(env.GROUP_GREETING, true),
    publicMode: bool(env.PUBLIC_MODE, true),
    autoStickerPrivate: bool(env.AUTO_STICKER_PRIVATE, true),
    whitelistMode: bool(env.WHITELIST_MODE, false),
    ownerNumbers: (env.OWNER_NUMBERS || "").split(",").map(n => n.trim()).filter(Boolean),
    autoPlayDefault: bool(env.AUTO_PLAY_DEFAULT, true),
    maxStickerSeconds: clamp(num(env.MAX_STICKER_SECONDS, 10), 1, 10),
    maxAudioSeconds: clamp(num(env.MAX_AUDIO_SECONDS, 30), 1, 600),
    maxDownloadMB: clamp(num(env.MAX_DOWNLOAD_MB, 300), 1, 2000),
    soundStickerSeconds: clamp(num(env.SA_MAX_SECONDS, 60), 10, 300),
    soundStickerKB: clamp(num(env.SA_MAX_KB, 1024), 300, 1024),
    pendingTimeoutSec: clamp(num(env.PENDING_TIMEOUT_SEC, 120), 15, 3600),
    playCooldownSec: clamp(num(env.PLAY_COOLDOWN_SEC, 3), 0, 3600),
    userCooldownSec: clamp(num(env.USER_COOLDOWN_SEC, 10), 0, 3600),
    groupCooldownSec: clamp(num(env.GROUP_COOLDOWN_SEC, 15), 0, 3600),
    maxJobs: clamp(num(env.MAX_JOBS, Math.min(4, os.availableParallelism?.() || os.cpus().length || 1)), 1, 32),
    normalizeAudio: bool(env.NORMALIZE_AUDIO, true),
    trimSilence: bool(env.TRIM_SILENCE, true),
    reactions: bool(env.REACTIONS, true),
    fetchWaVersion: bool(env.FETCH_WA_VERSION, true),
    ffmpegPath: env.FFMPEG_PATH || '',
    logLevel: env.LOG_LEVEL || 'info',
    baileysLogLevel: env.BAILEYS_LOG_LEVEL || 'silent',
    enabled: true,
    api: {
      enabled: bool(env.API_ENABLED, false),
      host: env.API_HOST || '127.0.0.1',
      port: clamp(num(env.API_PORT, 8787), 0, 65535),
      token: String(env.API_TOKEN || ''),
      corsOrigins: list(env.API_CORS_ORIGINS),
      trustProxy: bool(env.API_TRUST_PROXY, false),
      maxBodyMB: clamp(num(env.API_MAX_BODY_MB, 25), 1, 200),
      ratePerMin: clamp(num(env.API_RATE_PER_MIN, 120), 1, 10_000),
      sendPerMin: clamp(num(env.API_SEND_PER_MIN, 20), 1, 1000)
    },
    webhook: {
      url: env.WEBHOOK_URL || '',
      secret: String(env.WEBHOOK_SECRET || ''),
      events: list(env.WEBHOOK_EVENTS)
    }
  };
}

export function loadEnvAndConfig(file = '.env') {
  if (existsSync(file) && typeof process.loadEnvFile === 'function') process.loadEnvFile(file);
  return loadConfig(process.env);
}
