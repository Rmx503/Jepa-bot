/**
 * API HTTP de control remoto (para el panel web AlexRPJ u otra app).
 *
 * Seguridad:
 *  - apagada por defecto (API_ENABLED=true para activarla) y escuchando solo en 127.0.0.1,
 *  - token obligatorio (≥ 32 caracteres) comparado en tiempo constante,
 *  - límite de peticiones por IP, bloqueo tras varios tokens incorrectos y límite de envíos por minuto,
 *  - CORS solo para los orígenes que pongas en API_CORS_ORIGINS,
 *  - NO expone las conversaciones: solo maneja las funciones del bot.
 */
import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { UserError } from '../lib/errors.js';
import { hexToSha } from '../lib/store.js';
import { sha256b64 } from '../lib/util.js';
import { detectFormat, hasAudioTrack } from '../lib/media.js';
import { updateSettings, publicSettings } from '../settings.js';
import { isChannelJid } from '../lib/channel.js';

const VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const digest = (s) => createHash('sha256').update(String(s)).digest();
export const tokenMatches = (given, expected) => !!expected && timingSafeEqual(digest(given), digest(expected));

/** Contador por ventana fija: hit(clave, límite) → true si se permite. */
class RateWindow {
  constructor(windowMs) {
    this.windowMs = windowMs;
    this.map = new Map();
  }
  count(key) {
    const now = Date.now();
    const e = this.map.get(key);
    if (!e || now - e.start >= this.windowMs) return 0;
    return e.n;
  }
  hit(key, limit) {
    const now = Date.now();
    let e = this.map.get(key);
    if (!e || now - e.start >= this.windowMs) {
      e = { start: now, n: 0 };
      this.map.set(key, e);
      if (this.map.size > 10_000) for (const [k, v] of this.map) if (now - v.start >= this.windowMs) this.map.delete(k);
    }
    e.n++;
    return e.n <= limit;
  }
}

function decodeBase64Media(value, field) {
  if (typeof value !== 'string' || !value.length) throw new HttpError(400, `"${field}" debe ser el archivo en base64 (o data URL)`);
  const b64 = value.startsWith('data:') ? value.slice(value.indexOf(',') + 1) : value;
  if (!/^[A-Za-z0-9+/=\s_-]+$/.test(b64)) throw new HttpError(400, `"${field}" no es base64 válido`);
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length) throw new HttpError(400, `"${field}" está vacío`);
  return buf;
}

const MODES = new Set(['contain', 'crop', 'circle']);
const pickMode = (mode) => {
  if (mode === undefined) return 'auto';
  if (!MODES.has(mode)) throw new HttpError(400, '"mode" debe ser contain, crop o circle');
  return mode;
};
const optionalName = (name) => {
  if (name === undefined || name === null || name === '') return null;
  if (typeof name !== 'string' || name.length > 40) throw new HttpError(400, '"name" debe ser texto de hasta 40 caracteres');
  return name.trim() || null;
};

/**
 * @param {object} deps
 * @param {import('../bot/bot.js').Bot} deps.bot
 * @param {object} deps.state  estado de conexión compartido con index.js
 */
export function createApiServer({ bot, state, logger }) {
  const { config, store, events } = bot;
  const api = config.api;
  const maxBody = api.maxBodyMB * 1024 * 1024;
  const perIp = new RateWindow(60_000);
  const authFails = new RateWindow(10 * 60_000);
  const sends = new RateWindow(60_000);
  const sseClients = new Set();

  /* ---------------- utilidades ---------------- */

  const clientIp = (req) => {
    if (api.trustProxy) {
      const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      if (fwd) return fwd;
    }
    return req.socket.remoteAddress || '?';
  };

  const send = (res, status, body, headers = {}) => {
    const isBuf = Buffer.isBuffer(body);
    const payload = isBuf ? body : JSON.stringify(body);
    res.writeHead(status, {
      'content-type': isBuf ? headers['content-type'] : 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(payload),
      ...headers
    });
    res.end(payload);
  };

  const readJson = (req) =>
    new Promise((resolve, reject) => {
      const type = String(req.headers['content-type'] || '');
      if (!type.includes('application/json')) return reject(new HttpError(415, 'Usa Content-Type: application/json'));
      const declared = Number(req.headers['content-length'] || 0);
      if (declared > maxBody) return reject(new HttpError(413, `El cuerpo supera ${api.maxBodyMB} MB`));
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > maxBody) {
          reject(new HttpError(413, `El cuerpo supera ${api.maxBodyMB} MB`));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (!size) return resolve({});
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new HttpError(400, 'JSON inválido'));
        }
      });
      req.on('error', reject);
    });

  const requireConnected = () => {
    if (state.connection !== 'open' || !bot.sock) throw new HttpError(503, 'El bot no está conectado a WhatsApp');
  };

  const requireSendQuota = () => {
    if (!sends.hit('global', api.sendPerMin)) throw new HttpError(429, `Límite de ${api.sendPerMin} envíos por minuto (protege tu número de bloqueos)`);
  };

  /** Acepta número con código de país, JID de usuario/LID, JID de grupo, JID de canal o «canal» (el configurado). */
  const resolveJid = async (to) => {
    if (typeof to !== 'string' || !to.trim()) throw new HttpError(400, '"to" es obligatorio');
    const t = to.trim();
    if (/^(canal|channel)$/i.test(t)) return (await bot.postableChannel()).id;
    if (/^[\d-]+@g\.us$/.test(t) || /^\d+@(s\.whatsapp\.net|lid)$/.test(t) || isChannelJid(t)) return t;
    const digits = t.replace(/[\s+().-]/g, '');
    if (!/^\d{8,15}$/.test(digits)) {
      throw new HttpError(400, '"to" debe ser un número con código de país (ej. 5215512345678), un grupo (…@g.us), un canal (…@newsletter o "canal") o un JID');
    }
    const [res] = (await bot.sock.onWhatsApp(digits)) || [];
    if (!res?.exists) throw new HttpError(404, 'Ese número no tiene WhatsApp');
    return res.jid;
  };

  const sonoroParam = (hex) => {
    const sha = hexToSha(hex);
    if (!sha || !store.sound(sha)) throw new HttpError(404, 'Sticker sonoro no encontrado');
    return sha;
  };

  const packFromBody = (body) => {
    const who = typeof body.author === 'string' && body.author.trim() ? body.author.trim().slice(0, 60) : config.botName;
    return {
      packName: (typeof body.pack === 'string' && body.pack.trim() ? body.pack.trim().slice(0, 60) : config.packName).replaceAll('{name}', who),
      publisher: (typeof body.author === 'string' && body.author.trim() ? who : config.packAuthor).replaceAll('{name}', who)
    };
  };

  /* ---------------- rutas ---------------- */

  const routes = [
    ['GET', /^\/api\/health$/, () => ({ ok: true }), { auth: false }],

    ['GET', /^\/api\/status$/, () => ({
      version: VERSION,
      connection: state.connection,
      linked: !!state.registered,
      me: state.me || null,
      qr: state.connection === 'open' ? null : state.qr || null,
      pairingCode: state.connection === 'open' ? null : state.pairingCode || null,
      enabled: config.enabled !== false,
      uptimeSec: Math.round((Date.now() - bot.startedAt) / 1000),
      stats: store.data.stats,
      sonoros: Object.keys(store.data.sounds).length,
      queue: { active: bot.cpu.active(), pending: bot.cpu.pending() },
      memoryMB: Math.round(process.memoryUsage().rss / 1024 / 1024)
    })],

    ['POST', /^\/api\/pairing-code$/, async ({ body }) => {
      if (state.registered) throw new HttpError(409, 'El bot ya está vinculado');
      const phone = String(body.phone || '').replace(/\D/g, '');
      if (!/^\d{8,15}$/.test(phone)) throw new HttpError(400, '"phone" debe ser el número del bot con código de país');
      if (typeof state.requestPairingCode !== 'function') throw new HttpError(503, 'Conexión no lista, reintenta en unos segundos');
      return { code: await state.requestPairingCode(phone) };
    }],

    ['GET', /^\/api\/settings$/, () => ({ settings: publicSettings(config) })],

    ['PATCH', /^\/api\/settings$/, ({ body }) => {
      const r = updateSettings(config, store, body);
      if (r.errors) throw Object.assign(new HttpError(400, 'Ajustes inválidos'), { details: r.errors });
      events.publish('settings.updated', { keys: Object.keys(body) });
      return r;
    }],

    ['GET', /^\/api\/pending$/, () => ({ pending: bot.pendingList() })],

    ['GET', /^\/api\/channel$/, async () => {
      requireConnected();
      return { channel: await bot.channelInfo({ fresh: true }) };
    }],

    ['POST', /^\/api\/groups\/join$/, async ({ body }) => {
      requireConnected();
      if (typeof body.link !== 'string') throw new HttpError(400, '"link" es obligatorio (https://chat.whatsapp.com/…)');
      return { group: await bot.joinGroup(body.link) };
    }],

    ['GET', /^\/api\/groups$/, async () => {
      requireConnected();
      const all = await bot.sock.groupFetchAllParticipating();
      return {
        groups: Object.values(all || {}).map((g) => ({
          id: g.id,
          subject: g.subject,
          size: g.participants?.length || g.size || 0,
          autoplay: bot.autoPlayEnabled(g.id)
        }))
      };
    }],

    ['GET', /^\/api\/chats$/, () => ({
      defaultAutoplay: config.autoPlayDefault,
      chats: Object.entries(store.data.chats).map(([jid, c]) => ({ jid, autoplay: c.autoplay ?? config.autoPlayDefault }))
    })],

    ['PATCH', /^\/api\/chats\/([^/]+)$/, ({ params, body }) => {
      const jid = params[0];
      if (!/^[\d-]+@(g\.us|s\.whatsapp\.net|lid)$/.test(jid)) throw new HttpError(400, 'JID de chat inválido');
      if (typeof body.autoplay !== 'boolean') throw new HttpError(400, '"autoplay" debe ser true o false');
      store.setChat(jid, { autoplay: body.autoplay });
      events.publish('chat.updated', { jid, autoplay: body.autoplay });
      return { jid, autoplay: body.autoplay };
    }],

    ['GET', /^\/api\/sonoros$/, ({ query }) => {
      const chat = query.get('chat');
      const list = store.listSounds((s) => !chat || s.chat === chat).map((s) => bot.sonoroInfo(s.sha, s));
      return { sonoros: list };
    }],

    ['POST', /^\/api\/sonoros$/, async ({ body }) => {
      const media = decodeBase64Media(body.media, 'media');
      const mode = pickMode(body.mode);
      const name = optionalName(body.name);
      let audio = body.audio !== undefined ? decodeBase64Media(body.audio, 'audio') : null;
      if (!audio) {
        if (await hasAudioTrack(media).catch(() => false)) audio = media;
        else throw new HttpError(400, 'Falta "audio" (o manda en "media" un vídeo con sonido)');
      }
      const link = body.link === true && detectFormat(media) === 'webp';
      let to = null;
      if (body.to !== undefined) {
        requireConnected();
        to = await resolveJid(body.to);
      }
      const made = await bot.makeSonoro({ visualBuffer: media, audioBuffer: audio, linkSha: link ? sha256b64(media) : null, mode, long: body.short !== true, ...packFromBody(body) });
      await store.saveSound(made.sha, { ...made.voice, name, creator: 'api', chat: to || 'api', webp: made.webp });
      const info = bot.sonoroInfo(made.sha);
      events.publish('sonoro.created', { ...info, source: 'api', linked: made.linked });
      if (to) {
        requireSendQuota();
        await bot.sendSonoro(to, made.sha);
      }
      return { status: 201, body: { sonoro: info, sentTo: to, stickerCut: made.cut, audioCut: made.voice.cut } };
    }],

    ['GET', /^\/api\/sonoros\/([0-9a-f]{64})$/, ({ params }) => ({ sonoro: bot.sonoroInfo(sonoroParam(params[0])) })],

    ['PATCH', /^\/api\/sonoros\/([0-9a-f]{64})$/, ({ params, body }) => {
      const sha = sonoroParam(params[0]);
      store.sound(sha).name = optionalName(body.name);
      store.save();
      return { sonoro: bot.sonoroInfo(sha) };
    }],

    ['DELETE', /^\/api\/sonoros\/([0-9a-f]{64})$/, async ({ params }) => {
      const sha = sonoroParam(params[0]);
      await store.removeSound(sha);
      events.publish('sonoro.deleted', { id: params[0], source: 'api' });
      return { deleted: params[0] };
    }],

    ['GET', /^\/api\/sonoros\/([0-9a-f]{64})\/audio$/, async ({ params }) => {
      const { ogg } = await store.readSoundAudio(store.sound(sonoroParam(params[0])));
      return { raw: ogg, type: 'audio/ogg' };
    }],

    ['GET', /^\/api\/sonoros\/([0-9a-f]{64})\/sticker$/, async ({ params }) => {
      const webp = await store.readSticker(store.sound(sonoroParam(params[0])));
      if (!webp) throw new HttpError(404, 'Ese sonoro no tiene copia del sticker');
      return { raw: webp, type: 'image/webp' };
    }],

    ['POST', /^\/api\/send\/text$/, async ({ body }) => {
      requireConnected();
      if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 4096) throw new HttpError(400, '"text" debe tener entre 1 y 4096 caracteres');
      const to = await resolveJid(body.to);
      requireSendQuota();
      const sent = await bot.send(to, { text: body.text });
      return { sentTo: to, messageId: sent?.key?.id || null };
    }],

    ['POST', /^\/api\/send\/sticker$/, async ({ body }) => {
      requireConnected();
      const media = decodeBase64Media(body.media, 'media');
      const mode = pickMode(body.mode);
      const to = await resolveJid(body.to);
      requireSendQuota();
      const st = await bot.cpu(() => bot.media.createSticker(media, { mode, maxSeconds: config.maxStickerSeconds, ...packFromBody(body), emojis: ['✨'] }));
      const sent = await bot.sendStickerTo(to, st.webp, st.animated);
      store.bump('stickers');
      events.publish('sticker.created', { chat: to, animated: st.animated, source: 'api' });
      return { sentTo: to, messageId: sent?.key?.id || null, animated: st.animated, cut: !!st.cut };
    }],

    ['POST', /^\/api\/send\/sonoro$/, async ({ body }) => {
      requireConnected();
      if (typeof body.id !== 'string') throw new HttpError(400, '"id" del sonoro es obligatorio');
      const sha = sonoroParam(body.id);
      const to = await resolveJid(body.to);
      requireSendQuota();
      await bot.sendSonoro(to, sha, { withAudio: body.audio !== false });
      return { sentTo: to, id: body.id };
    }],

    ['GET', /^\/api\/events$/, ({ req, res }) => {
      if (sseClients.size >= 20) throw new HttpError(429, 'Demasiadas conexiones de eventos abiertas');
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no'
      });
      const write = (evt) => res.write(`id: ${evt.id}\nevent: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`);
      res.write('retry: 5000\n\n');
      const last = Number(req.headers['last-event-id'] || 0);
      if (last) events.recent.filter((e) => e.id > last).forEach(write);
      const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
      events.on('event', write);
      sseClients.add(res);
      req.on('close', () => {
        clearInterval(ping);
        events.off('event', write);
        sseClients.delete(res);
      });
      return { streaming: true };
    }]
  ];

  /* ---------------- servidor ---------------- */

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    const url = new URL(req.url, 'http://localhost');
    const ip = clientIp(req);
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('referrer-policy', 'no-referrer');

    const origin = req.headers.origin;
    if (origin && (api.corsOrigins.includes(origin) || api.corsOrigins.includes('*'))) {
      res.setHeader('access-control-allow-origin', api.corsOrigins.includes('*') ? '*' : origin);
      res.setHeader('vary', 'Origin');
      res.setHeader('access-control-allow-headers', 'Authorization, Content-Type, Last-Event-ID');
      res.setHeader('access-control-allow-methods', 'GET, POST, PATCH, DELETE, OPTIONS');
      res.setHeader('access-control-max-age', '600');
    }
    if (req.method === 'OPTIONS') return send(res, 204, Buffer.alloc(0), { 'content-type': 'text/plain' });

    try {
      if (!perIp.hit(ip, api.ratePerMin)) throw new HttpError(429, 'Demasiadas peticiones, espera un minuto');
      let match = null;
      let route = null;
      const methodAllowed = [];
      for (const r of routes) {
        const m = r[1].exec(url.pathname);
        if (!m) continue;
        methodAllowed.push(r[0]);
        if (r[0] === req.method) {
          route = r;
          match = m;
          break;
        }
      }
      if (!route) throw new HttpError(methodAllowed.length ? 405 : 404, methodAllowed.length ? 'Método no permitido' : 'Ruta no encontrada');

      const needsAuth = route[3]?.auth !== false;
      if (needsAuth) {
        if (authFails.count(ip) >= 10) throw new HttpError(429, 'Demasiados intentos con token incorrecto. Espera 10 minutos.');
        const header = String(req.headers.authorization || '');
        const given = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
        if (!given || !tokenMatches(given, api.token)) {
          authFails.hit(ip, Infinity);
          throw new HttpError(401, 'Token inválido o ausente (cabecera Authorization: Bearer <API_TOKEN>)');
        }
      }

      const body = ['POST', 'PATCH', 'PUT'].includes(req.method) ? await readJson(req) : {};
      const params = match.slice(1).map((p) => decodeURIComponent(p));
      const out = await route[2]({ req, res, body, params, query: url.searchParams });
      if (out?.streaming) return;
      if (out?.raw) return send(res, 200, out.raw, { 'content-type': out.type });
      if (out?.status) return send(res, out.status, out.body);
      send(res, 200, out ?? {});
    } catch (err) {
      let status = 500;
      let body = { error: 'Error interno' };
      if (err instanceof HttpError) {
        status = err.status;
        body = { error: err.message, ...(err.details ? { details: err.details } : {}) };
      } else if (err instanceof UserError) {
        status = 422;
        body = { error: err.message };
      } else {
        logger.error('API: error inesperado en', req.method, url.pathname, err?.stack || err);
      }
      if (!res.headersSent) send(res, status, body);
      else res.end();
    } finally {
      logger.debug?.(`API ${req.method} ${url.pathname} → ${res.statusCode} (${Date.now() - started} ms) ${ip}`);
    }
  });
  server.requestTimeout = 120_000;
  server.headersTimeout = 20_000;

  return {
    server,
    start: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(api.port, api.host, () => resolve(server.address()));
      }),
    stop: () =>
      new Promise((resolve) => {
        for (const c of sseClients) c.end();
        server.close(() => resolve());
        server.closeAllConnections?.();
      })
  };
}
