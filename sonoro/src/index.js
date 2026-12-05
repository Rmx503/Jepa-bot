#!/usr/bin/env node
/**
 * Punto de entrada: conecta con WhatsApp (QR o código de emparejamiento),
 * se reconecta solo y pasa cada mensaje nuevo al bot.
 */
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
  makeCacheableSignalKeyStore,
  proto
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { rm, chmod } from 'node:fs/promises';
import { loadEnvAndConfig } from './config.js';
import { createLogger } from './lib/logger.js';
import { Store } from './lib/store.js';
import { setFfmpegPath, checkFfmpeg } from './lib/ffmpeg.js';
import { setAnimatedEncoder } from './lib/media.js';
import { Bot } from './bot/bot.js';
import { installCapture } from './lib/capture.js';
import { EventBus } from './lib/events.js';
import { applyStoredSettings } from './settings.js';
import { createApiServer } from './api/server.js';
import { startWebhooks } from './api/webhooks.js';

const config = loadEnvAndConfig();
const log = createLogger(config.logLevel);
const baileysLogger = pino({ level: config.baileysLogLevel });

process.on('unhandledRejection', (err) => log.error('Promesa rechazada sin manejar:', err?.stack || err));

async function main() {
  if (config.ffmpegPath) setFfmpegPath(config.ffmpegPath);
  const ff = await checkFfmpeg();
  if (!ff.ok) {
    log.error(`ffmpeg no está disponible o le faltan codificadores: ${ff.missing.join(', ')}. ${ff.error || ''}`);
    log.error('Instálalo (Ubuntu/Debian: sudo apt install ffmpeg · Termux: pkg install ffmpeg · Windows: winget install ffmpeg) o define FFMPEG_PATH.');
    process.exit(1);
  }
  setAnimatedEncoder(ff.animatedEncoder);

  const store = await Store.open(config.dataDir);
  const applied = applyStoredSettings(config, store); // ajustes cambiados desde el panel
  const events = new EventBus();
  const bot = new Bot({ config, store, logger: log, events });
  installCapture(proto, bot.capture); // solo mira mientras el dueño usa .captura
  if (Object.keys(applied).length) log.info(`⚙️  Ajustes del panel aplicados: ${Object.keys(applied).join(', ')}`);

  // Estado de la conexión, compartido con la API (el panel puede mostrar el QR o pedir un código).
  const link = { connection: 'connecting', registered: false, me: null, qr: null, pairingCode: null, requestPairingCode: null };
  const setLink = (patch) => {
    Object.assign(link, patch);
    events.publish('connection', { connection: link.connection, linked: link.registered, me: link.me, ...(patch.reason ? { reason: patch.reason } : {}) });
  };

  let api = null;
  if (config.api.enabled) {
    if (config.api.token.length < 32) {
      log.error('🔒 API desactivada: API_TOKEN debe tener al menos 32 caracteres. Genera uno con: npm run token');
    } else {
      api = createApiServer({ bot, state: link, logger: log });
      try {
        const addr = await api.start();
        log.info(`🛰️  API de control escuchando en http://${addr.address}:${addr.port}/api (token requerido)`);
        if (!['127.0.0.1', '::1', 'localhost'].includes(config.api.host)) {
          log.warn('La API escucha fuera de este equipo: ponla detrás de HTTPS (proxy inverso o túnel) antes de exponerla a Internet.');
        }
      } catch (err) {
        log.error('No se pudo iniciar la API:', err?.message || err);
        api = null;
      }
    }
  }

  let webhooks = null;
  if (config.webhook.url) {
    if (config.webhook.secret.length < 16) {
      log.error('🔒 Avisos desactivados: WEBHOOK_SECRET debe tener al menos 16 caracteres (npm run token).');
    } else {
      if (!/^https:\/\//.test(config.webhook.url) && !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/)/.test(config.webhook.url)) {
        log.warn('WEBHOOK_URL no usa HTTPS: los avisos viajarían sin cifrar.');
      }
      webhooks = startWebhooks({ events, url: config.webhook.url, secret: config.webhook.secret, filter: config.webhook.events, logger: log });
      log.info(`📨 Avisos activados hacia ${new URL(config.webhook.url).host}`);
    }
  }

  log.info(`🤖 ${config.botName} · prefijos: ${config.prefixes.join(' ')} · trabajos simultáneos: ${config.maxJobs}`);
  if (!config.owners.length) log.warn('OWNER_NUMBERS está vacío: solo el propio número del bot tendrá permisos de dueño.');

  let sock = null;
  let retries = 0;
  let stopping = false;

  // Programa una (re)conexión; si falla al montar el socket, vuelve a intentarlo.
  const reconnect = (delayMs = 0) => {
    if (stopping) return;
    setTimeout(() => {
      connect().catch((err) => {
        log.error('No se pudo iniciar la conexión:', err?.message || err);
        reconnect(10_000);
      });
    }, delayMs);
  };

  const connect = async () => {
    const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
    // La carpeta de sesión da acceso total a la cuenta: solo el usuario actual puede leerla.
    await chmod(config.authDir, 0o700).catch(() => {});
    let version;
    if (config.fetchWaVersion) {
      try {
        ({ version } = await fetchLatestBaileysVersion());
      } catch {
        /* sin red hacia GitHub: Baileys usa su versión integrada */
      }
    }

    link.connection = 'connecting';
    sock = makeWASocket({
      ...(version ? { version } : {}),
      logger: baileysLogger,
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, baileysLogger) },
      browser: Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      getMessage: async (key) => bot.getMessage(key),
      cachedGroupMetadata: async (jid) => bot.cachedGroupMetadata(jid)
    });
    bot.attach(sock);
    const current = sock;
    let pairingRequested = false;
    link.registered = !!state.creds.registered;
    link.requestPairingCode = async (phone) => {
      if (current.authState.creds.registered) throw new Error('El bot ya está vinculado');
      const code = await current.requestPairingCode(phone);
      link.pairingCode = code?.match(/.{1,4}/g)?.join('-') || code;
      events.publish('pairing.code', { code: link.pairingCode });
      return link.pairingCode;
    };

    current.ev.on('creds.update', saveCreds);

    current.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      if (qr && !current.authState.creds.registered) {
        if (qr !== link.qr) {
          link.qr = qr;
          events.publish('qr', { qr });
        }
        if (config.pairingNumber) {
          if (!pairingRequested) {
            pairingRequested = true;
            try {
              const pretty = await link.requestPairingCode(config.pairingNumber);
              log.info(`🔑 Código de vinculación para +${config.pairingNumber}: \x1b[1m${pretty}\x1b[0m`);
              log.info('   WhatsApp → Dispositivos vinculados → Vincular dispositivo → "Vincular con número de teléfono".');
            } catch (err) {
              pairingRequested = false;
              log.error('No se pudo pedir el código de vinculación:', err?.message || err);
            }
          }
        } else {
          log.info('📱 Escanea este QR en WhatsApp → Dispositivos vinculados → Vincular dispositivo:');
          qrcode.generate(qr, { small: true });
        }
      }

      if (connection === 'open') {
        retries = 0;
        setLink({ connection: 'open', registered: true, me: current.user?.id?.split(':')[0] || null, qr: null, pairingCode: null });
        log.info(`✅ Conectado como ${current.user?.name || ''} (${current.user?.id?.split(':')[0]}). Escribe ${config.prefixes[0]}menu en cualquier chat.`);
      }

      if (connection === 'close') {
        if (stopping || current !== sock) return;
        const code = lastDisconnect?.error?.output?.statusCode;
        const reason = lastDisconnect?.error?.message || 'desconocido';
        setLink({ connection: code === DisconnectReason.loggedOut ? 'logged_out' : 'close', reason: `${code ?? '?'}: ${reason}` });
        if (code === DisconnectReason.loggedOut) Object.assign(link, { registered: false, me: null });
        if (code === DisconnectReason.loggedOut) {
          log.warn('🔒 La sesión se cerró desde el teléfono. Borro las credenciales: vuelve a vincular el bot.');
          await rm(config.authDir, { recursive: true, force: true });
          reconnect(1500);
          return;
        }
        if (code === DisconnectReason.connectionReplaced) {
          log.error('⚠️ Se abrió otra sesión con estas mismas credenciales (¿el bot corre dos veces?). Me detengo para no pelear por la conexión.');
          await shutdown(1);
          return;
        }
        if (code === DisconnectReason.forbidden) {
          log.error('⛔ WhatsApp rechazó la conexión (403). Puede que el número esté bloqueado o restringido.');
          await shutdown(1);
          return;
        }
        if (code === DisconnectReason.restartRequired) {
          log.info('🔄 Vinculado. Reiniciando la conexión…');
          reconnect(0);
          return;
        }
        retries++;
        const wait = Math.min(60_000, 1000 * 2 ** Math.min(retries, 6));
        log.warn(`Conexión cerrada (${code ?? '?'}: ${reason}). Reintento en ${Math.round(wait / 1000)}s…`);
        if (code === DisconnectReason.badSession && retries > 5) {
          log.warn(`La sesión parece dañada. Si sigue fallando, borra la carpeta "${config.authDir}" y vuelve a vincular.`);
        }
        reconnect(wait);
      }
    });

    current.ev.on('messages.upsert', ({ messages, type }) => {
      if (type !== 'notify') return; // ignoramos historial/sincronización
      for (const msg of messages) bot.handle(msg);
    });

    current.ev.on('groups.update', (updates) => updates.forEach((u) => u.id && bot.invalidateGroup(u.id)));
    current.ev.on('group-participants.update', ({ id }) => bot.invalidateGroup(id));
  };

  const shutdown = async (code = 0) => {
    if (stopping) return;
    stopping = true;
    log.info('Guardando y saliendo…');
    webhooks?.stop();
    await api?.stop().catch(() => {});
    try {
      await store.flush();
    } catch (err) {
      log.error('No se pudo guardar la base de datos:', err?.message);
    }
    try {
      sock?.end?.(undefined);
    } catch {
      /* ya cerrado */
    }
    process.exit(code);
  };
  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));

  await connect();
}

main().catch((err) => {
  log.error('Error fatal:', err?.stack || err);
  process.exit(1);
});
