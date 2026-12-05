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
    botName: env.BOT_NAME || 'Sticker Sonoro Bot',
    prefixes: list(env.PREFIXES, '.,!,/,#'),
    // Números (solo dígitos, con código de país) con permisos de dueño.
    owners: list(env.OWNER_NUMBERS).map((n) => n.replace(/\D/g, '')).filter(Boolean),
    // Metadatos de los stickers. {name} se reemplaza por el nombre de quien lo pide.
    packName: env.PACK_NAME || 'Sticker Sonoro Bot',
    packAuthor: env.PACK_AUTHOR || '{name}',
    // Canal de WhatsApp donde publica .canal (enlace https://whatsapp.com/channel/… o JID …@newsletter).
    // El número del bot tiene que ser administrador del canal.
    channel: String(env.CHANNEL || '').trim(),
    // Si se define, se vincula con código de 8 dígitos en vez de QR.
    pairingNumber: String(env.PAIRING_NUMBER || '').replace(/\D/g, ''),
    authDir: path.resolve(env.AUTH_DIR || 'auth'),
    dataDir: path.resolve(env.DATA_DIR || 'data'),
    // true = el bot comparte número con otro asistente (p. ej. uno en WhatsApp Web): ignora lo que manda
    // esa cuenta desde sus otros dispositivos, para no tomar sus respuestas como órdenes del dueño.
    sharedNumber: bool(env.SHARED_NUMBER, false),
    // En grupos, cualquiera puede usar los comandos del bot aunque PUBLIC_MODE sea false (los del dueño siguen siendo
    // solo del dueño).
    publicGroups: bool(env.PUBLIC_GROUPS, true),
    // Al entrar a un grupo por su link, saluda y explica cómo usarlo.
    groupGreeting: bool(env.GROUP_GREETING, true),
    // false = solo los dueños pueden usar el bot
    publicMode: bool(env.PUBLIC_MODE, true),
    // En chats privados, cualquier foto/vídeo/GIF sin comando se convierte en sticker.
    autoStickerPrivate: bool(env.AUTO_STICKER_PRIVATE, true),
    // Reproducir el audio de los stickers sonoros automáticamente (valor por defecto de cada chat).
    autoPlayDefault: bool(env.AUTO_PLAY_DEFAULT, true),
    maxStickerSeconds: clamp(num(env.MAX_STICKER_SECONDS, 10), 1, 10),
    maxAudioSeconds: clamp(num(env.MAX_AUDIO_SECONDS, 30), 1, 600),
    maxDownloadMB: clamp(num(env.MAX_DOWNLOAD_MB, 300), 1, 2000),
    // Hasta cuántos segundos dura un sticker con sonido (.sa): video y audio. Si el video es más largo se recorta solo;
    // si no cabe, se prueba más corto. 60 s está probado en iPhone; se puede subir para probar más.
    soundStickerSeconds: clamp(num(env.SA_MAX_SECONDS, 60), 10, 300),
    // Peso máximo (KB) del sticker con sonido. Siempre sale fluido (15 cuadros/s): con más peso cabe más tiempo
    // y más detalle, pero el iPhone solo deja REENVIAR desde favoritos los de hasta 1 MB (probado: 1 MB sí, 1.5 MB
    // no: «This sticker is no longer available»). Por eso el máximo es 1 MB.
    soundStickerKB: clamp(num(env.SA_MAX_KB, 1024), 300, 1024),
    pendingTimeoutSec: clamp(num(env.PENDING_TIMEOUT_SEC, 120), 15, 3600),
    playCooldownSec: clamp(num(env.PLAY_COOLDOWN_SEC, 3), 0, 3600),
    userCooldownSec: clamp(num(env.USER_COOLDOWN_SEC, 3), 0, 3600),
    maxJobs: clamp(num(env.MAX_JOBS, Math.min(4, os.availableParallelism?.() || os.cpus().length || 1)), 1, 32),
    normalizeAudio: bool(env.NORMALIZE_AUDIO, true),
    trimSilence: bool(env.TRIM_SILENCE, true),
    reactions: bool(env.REACTIONS, true),
    // Consulta (solo lectura) el número de versión de WhatsApp Web en el repo oficial de Baileys.
    fetchWaVersion: bool(env.FETCH_WA_VERSION, true),
    ffmpegPath: env.FFMPEG_PATH || '',
    logLevel: env.LOG_LEVEL || 'info',
    baileysLogLevel: env.BAILEYS_LOG_LEVEL || 'silent',
    // false = el bot está en pausa (ignora mensajes). Se cambia desde la API.
    enabled: true,

    /* ---- API de control remoto (panel AlexRPJ) ---- */
    api: {
      enabled: bool(env.API_ENABLED, false),
      host: env.API_HOST || '127.0.0.1', // solo este equipo; usa 0.0.0.0 detrás de un proxy HTTPS
      port: clamp(num(env.API_PORT, 8787), 0, 65535),
      token: String(env.API_TOKEN || ''),
      corsOrigins: list(env.API_CORS_ORIGINS),
      trustProxy: bool(env.API_TRUST_PROXY, false),
      maxBodyMB: clamp(num(env.API_MAX_BODY_MB, 25), 1, 200),
      ratePerMin: clamp(num(env.API_RATE_PER_MIN, 120), 1, 10_000),
      sendPerMin: clamp(num(env.API_SEND_PER_MIN, 20), 1, 1000)
    },

    /* ---- Avisos hacia AlexRPJ (webhooks firmados) ---- */
    webhook: {
      url: env.WEBHOOK_URL || '',
      secret: String(env.WEBHOOK_SECRET || ''),
      events: list(env.WEBHOOK_EVENTS) // vacío = todos
    }
  };
}

/** Carga .env (si existe) y devuelve la configuración. */
export function loadEnvAndConfig(file = '.env') {
  if (existsSync(file) && typeof process.loadEnvFile === 'function') process.loadEnvFile(file);
  return loadConfig(process.env);
}
