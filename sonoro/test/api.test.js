/** Pruebas de la API de control remoto y de los avisos (webhooks). */
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Bot } from '../src/bot/bot.js';
import { Store } from '../src/lib/store.js';
import { EventBus } from '../src/lib/events.js';
import { loadConfig } from '../src/config.js';
import { createApiServer } from '../src/api/server.js';
import { startWebhooks, verifyWebhookSignature } from '../src/api/webhooks.js';
import { applyStoredSettings } from '../src/settings.js';
import { detectFormat } from '../src/lib/media.js';
import { makeFixtures } from './helpers.js';

const TOKEN = 'test-token-0123456789-abcdefghijklmnop';
const silent = { debug() {}, info() {}, warn() {}, error() {} };
const GROUP = '120363000000000009@g.us';
const CHANNEL = '120363888888888888@newsletter';

class FakeSock {
  constructor() {
    this.user = { id: '5215550000000:7@s.whatsapp.net' };
    this.sent = [];
    this.n = 0;
  }
  async sendMessage(jid, content) {
    const wa = { key: { remoteJid: jid, fromMe: true, id: `BOT${++this.n}` }, message: {} };
    if (content.sticker) wa.message.stickerMessage = { fileSha256: createHash('sha256').update(content.sticker).digest() };
    this.sent.push({ jid, content, wa });
    return wa;
  }
  async sendPresenceUpdate() {}
  async newsletterMetadata(type, key) {
    if (key !== CHANNEL) throw new Error('not found');
    return { id: CHANNEL, thread_metadata: { name: { text: 'Mi canal' } }, viewer_metadata: { role: this.channelRole || 'OWNER' } };
  }
  async onWhatsApp(num) {
    return num.startsWith('52') ? [{ jid: `${num}@s.whatsapp.net`, exists: true }] : [{ jid: `${num}@s.whatsapp.net`, exists: false }];
  }
  async groupFetchAllParticipating() {
    return { [GROUP]: { id: GROUP, subject: 'Amigos', participants: [{}, {}, {}] } };
  }
  out() {
    return this.sent.filter((s) => !s.content.react);
  }
}

let fx;
let dataDir;
let ctx;

async function setup(apiEnv = {}) {
  dataDir = await mkdtemp(path.join(tmpdir(), 'sabot-api-'));
  const config = loadConfig({
    DATA_DIR: dataDir,
    API_ENABLED: 'true',
    API_PORT: '0',
    API_TOKEN: TOKEN,
    API_CORS_ORIGINS: 'https://panel.alexrpj.test',
    API_SEND_PER_MIN: '100',
    ...apiEnv
  });
  const store = await Store.open(dataDir);
  const events = new EventBus();
  const sock = new FakeSock();
  const bot = new Bot({ config, store, logger: silent, events, download: async (m) => m.node.__buffer });
  bot.attach(sock);
  const state = { connection: 'open', registered: true, me: '5215550000000', requestPairingCode: async () => 'ABCD-EFGH' };
  const api = createApiServer({ bot, state, logger: silent });
  const { port } = await api.start();
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, p, body, { token = TOKEN, headers = {} } = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
    });
    const type = res.headers.get('content-type') || '';
    return { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };
  ctx = { config, store, events, sock, bot, state, api, base, call };
  return ctx;
}

const b64 = (buf) => buf.toString('base64');

before(async () => {
  fx = await makeFixtures();
});
after(() => fx?.cleanup());
beforeEach(() => setup());
afterEach(async () => {
  await ctx?.api.stop();
  await rm(dataDir, { recursive: true, force: true });
});

test('health es público; todo lo demás exige el token', async () => {
  assert.equal((await ctx.call('GET', '/api/health', undefined, { token: null })).status, 200);
  assert.equal((await ctx.call('GET', '/api/status', undefined, { token: null })).status, 401);
  assert.equal((await ctx.call('GET', '/api/status', undefined, { token: 'x'.repeat(40) })).status, 401);
  const ok = await ctx.call('GET', '/api/status');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.connection, 'open');
  assert.equal(ok.body.me, '5215550000000');
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
});

test('bloquea la IP tras 10 tokens incorrectos (aunque luego use el bueno)', async () => {
  for (let i = 0; i < 10; i++) await ctx.call('GET', '/api/status', undefined, { token: `malo-${i}` });
  const r = await ctx.call('GET', '/api/status');
  assert.equal(r.status, 429);
});

test('ajustes: se validan, se aplican en caliente y persisten', async () => {
  const bad = await ctx.call('PATCH', '/api/settings', { maxStickerSeconds: 99, hackeo: true });
  assert.equal(bad.status, 400);
  assert.ok(bad.body.details.maxStickerSeconds && bad.body.details.hackeo);

  const ok = await ctx.call('PATCH', '/api/settings', { packName: 'AlexRPJ Pack', publicMode: false, prefixes: ['!', '.'] });
  assert.equal(ok.status, 200);
  assert.equal(ctx.bot.config.packName, 'AlexRPJ Pack');
  assert.equal(ctx.bot.prefix, '!');
  await ctx.store.flush();

  const reopened = await Store.open(dataDir);
  const cfg = loadConfig({ DATA_DIR: dataDir });
  applyStoredSettings(cfg, reopened);
  assert.equal(cfg.packName, 'AlexRPJ Pack');
  assert.equal(cfg.publicMode, false);
  // Los ajustes de la API (token, puerto…) no se pueden tocar desde la API.
  assert.equal((await ctx.call('PATCH', '/api/settings', { api: { token: 'x' } })).status, 400);
});

test('pausa: con enabled=false el bot ignora los mensajes', async () => {
  await ctx.call('PATCH', '/api/settings', { enabled: false });
  await ctx.bot.handle({ key: { remoteJid: '5211111111111@s.whatsapp.net', id: 'X1' }, message: { conversation: '.ping' } });
  assert.equal(ctx.sock.out().length, 0);
  await ctx.call('PATCH', '/api/settings', { enabled: true });
  await ctx.bot.handle({ key: { remoteJid: '5211111111111@s.whatsapp.net', id: 'X2' }, message: { conversation: '.ping' } });
  assert.equal(ctx.sock.out().length, 1);
});

test('crear un sonoro desde la app con un vídeo y enviarlo a un número', async () => {
  const seen = [];
  ctx.events.on('event', (e) => seen.push(e.type));
  const r = await ctx.call('POST', '/api/sonoros', { media: b64(fx.files['clip.mp4']), name: 'jaja', to: '+52 1 555 123 4567' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const id = r.body.sonoro.id;
  assert.match(id, /^[0-9a-f]{64}$/);
  assert.equal(r.body.sentTo, '5215551234567@s.whatsapp.net');
  const [st, audio] = ctx.sock.out();
  assert.ok(st.content.sticker);
  assert.equal(audio.content.ptt, true);
  assert.ok(seen.includes('sonoro.created'));

  const list = await ctx.call('GET', '/api/sonoros');
  assert.equal(list.body.sonoros[0].name, 'jaja');
  assert.equal(detectFormat((await ctx.call('GET', `/api/sonoros/${id}/audio`)).body), 'ogg');
  assert.equal(detectFormat((await ctx.call('GET', `/api/sonoros/${id}/sticker`)).body), 'webp');
  assert.equal((await ctx.call('PATCH', `/api/sonoros/${id}`, { name: 'risa' })).body.sonoro.name, 'risa');
  assert.equal((await ctx.call('DELETE', `/api/sonoros/${id}`)).status, 200);
  assert.equal((await ctx.call('GET', `/api/sonoros/${id}`)).status, 404);
});

test('crear un sonoro con imagen exige audio; con imagen + audio funciona', async () => {
  const noAudio = await ctx.call('POST', '/api/sonoros', { media: b64(fx.files['photo.jpg']) });
  assert.equal(noAudio.status, 400);
  const ok = await ctx.call('POST', '/api/sonoros', { media: b64(fx.files['photo.jpg']), audio: `data:audio/ogg;base64,${b64(fx.files['voice.ogg'])}`, mode: 'circle' });
  assert.equal(ok.status, 201);
  assert.equal(ctx.sock.out().length, 0, 'sin "to" no se envía nada');
});

test('enviar texto, sticker y sonoro; números sin WhatsApp dan 404', async () => {
  assert.equal((await ctx.call('POST', '/api/send/text', { to: '4915112345678', text: 'hola' })).status, 404);
  assert.equal((await ctx.call('POST', '/api/send/text', { to: 'no-es-un-numero', text: 'hola' })).status, 400);
  const t = await ctx.call('POST', '/api/send/text', { to: GROUP, text: 'hola grupo' });
  assert.equal(t.status, 200);
  assert.equal(ctx.sock.out()[0].jid, GROUP);

  const s = await ctx.call('POST', '/api/send/sticker', { to: '5215551234567', media: b64(fx.files['photo.jpg']), pack: 'Pack', author: 'Alex' });
  assert.equal(s.status, 200);
  assert.ok(ctx.sock.out()[1].content.sticker);

  const created = await ctx.call('POST', '/api/sonoros', { media: b64(fx.files['clip.mp4']) });
  const so = await ctx.call('POST', '/api/send/sonoro', { to: GROUP, id: created.body.sonoro.id });
  assert.equal(so.status, 200);
  const last = ctx.sock.out().slice(-2);
  assert.ok(last[0].content.sticker && last[1].content.ptt);
});

test('límite de envíos por minuto', async () => {
  await ctx.api.stop();
  await rm(dataDir, { recursive: true, force: true });
  await setup({ API_SEND_PER_MIN: '2' });
  const go = () => ctx.call('POST', '/api/send/text', { to: GROUP, text: 'x' });
  assert.equal((await go()).status, 200);
  assert.equal((await go()).status, 200);
  assert.equal((await go()).status, 429);
});

test('sin conexión a WhatsApp los envíos responden 503', async () => {
  ctx.state.connection = 'close';
  assert.equal((await ctx.call('POST', '/api/send/text', { to: GROUP, text: 'x' })).status, 503);
  assert.equal((await ctx.call('POST', '/api/pairing-code', { phone: '5215550000000' })).status, 409, 'ya vinculado');
  ctx.state.registered = false;
  assert.equal((await ctx.call('POST', '/api/pairing-code', { phone: '5215550000000' })).body.code, 'ABCD-EFGH');
});

test('grupos y autoplay por chat', async () => {
  const g = await ctx.call('GET', '/api/groups');
  assert.deepEqual(g.body.groups[0], { id: GROUP, subject: 'Amigos', size: 3, autoplay: true });
  assert.equal((await ctx.call('PATCH', `/api/chats/${encodeURIComponent(GROUP)}`, { autoplay: false })).status, 200);
  assert.equal(ctx.bot.autoPlayEnabled(GROUP), false);
  assert.equal((await ctx.call('PATCH', '/api/chats/cualquiera', { autoplay: false })).status, 400);
});

test('protecciones HTTP: tipo de contenido, tamaño máximo y CORS', async () => {
  assert.equal((await ctx.call('POST', '/api/send/text', 'to=1', { headers: { 'content-type': 'text/plain' } })).status, 415);
  await ctx.api.stop();
  await rm(dataDir, { recursive: true, force: true });
  await setup({ API_MAX_BODY_MB: '1' });
  const big = await ctx.call('POST', '/api/sonoros', { media: 'A'.repeat(1.5 * 1024 * 1024) });
  assert.equal(big.status, 413);

  const pre = await fetch(`${ctx.base}/api/status`, { method: 'OPTIONS', headers: { origin: 'https://panel.alexrpj.test' } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), 'https://panel.alexrpj.test');
  const evil = await fetch(`${ctx.base}/api/status`, { method: 'OPTIONS', headers: { origin: 'https://malo.example' } });
  assert.equal(evil.headers.get('access-control-allow-origin'), null);
});

test('canal de eventos en vivo (SSE)', async () => {
  const res = await fetch(`${ctx.base}/api/events`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  setTimeout(() => ctx.events.publish('sonoro.created', { id: 'abc' }), 50);
  let text = '';
  while (!text.includes('sonoro.created')) text += new TextDecoder().decode((await reader.read()).value);
  assert.match(text, /event: sonoro\.created/);
  await reader.cancel();
});

test('avisos (webhooks): firmados, verificables y con reintento', async () => {
  const received = [];
  let fails = 1;
  const receiver = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (fails-- > 0) {
        res.writeHead(500).end();
        return;
      }
      const valid = verifyWebhookSignature({
        secret: 'secreto-de-prueba-123456',
        body,
        timestamp: req.headers['x-stickerbot-timestamp'],
        signature: req.headers['x-stickerbot-signature']
      });
      received.push({ valid, event: req.headers['x-stickerbot-event'], body: JSON.parse(body) });
      res.writeHead(200).end('ok');
    });
  });
  await new Promise((r) => receiver.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${receiver.address().port}/hook`;
  const wh = startWebhooks({ events: ctx.events, url, secret: 'secreto-de-prueba-123456', filter: ['sonoro.created'], logger: silent, retryDelays: [20] });
  ctx.events.publish('qr', { qr: 'no-debe-llegar-por-el-filtro' });
  ctx.events.publish('sonoro.created', { id: 'x1' });
  for (let i = 0; i < 100 && !received.length; i++) await new Promise((r) => setTimeout(r, 20));
  wh.stop();
  receiver.close();
  assert.equal(received.length, 1);
  assert.equal(received[0].valid, true);
  assert.equal(received[0].event, 'sonoro.created');
  assert.equal(received[0].body.data.id, 'x1');
  // Una firma manipulada no valida.
  assert.equal(verifyWebhookSignature({ secret: 'otro', body: '{}', timestamp: String(Math.floor(Date.now() / 1000)), signature: 'sha256=00' }), false);
});

test('el cliente de ejemplo para AlexRPJ funciona contra la API real', async () => {
  const { StickerBotClient } = await import('../examples/alexrpj-client.js');
  const client = new StickerBotClient({ baseUrl: ctx.base + '/', token: TOKEN });
  assert.equal((await client.status()).connection, 'open');
  await client.pause();
  assert.equal((await client.settings()).settings.enabled, false);

  const got = [];
  const stop = client.onEvents((evt) => got.push(evt.type));
  await new Promise((r) => setTimeout(r, 100));
  await client.resume();
  const { sonoro } = await client.createSonoro({ media: fx.files['clip.mp4'], name: 'desde AlexRPJ', to: GROUP });
  const blob = await client.sonoroAudio(sonoro.id);
  assert.equal(blob.type, 'audio/ogg');
  assert.ok(blob.size > 0);
  for (let i = 0; i < 50 && !got.includes('sonoro.created'); i++) await new Promise((r) => setTimeout(r, 20));
  stop();
  assert.ok(got.includes('settings.updated') && got.includes('sonoro.created'), got.join(','));

  await assert.rejects(new StickerBotClient({ baseUrl: ctx.base, token: 'x'.repeat(40) }).status(), (e) => e.status === 401);
});

test('canal: se configura por ajustes y se publica con to="canal"', async () => {
  const bad = await ctx.call('PATCH', '/api/settings', { channel: 'no es un canal' });
  assert.equal(bad.status, 400);
  assert.equal((await ctx.call('POST', '/api/send/sticker', { to: 'canal', media: b64(fx.files['photo.jpg']) })).status, 422, 'sin canal configurado');

  assert.equal((await ctx.call('PATCH', '/api/settings', { channel: CHANNEL })).status, 200);
  assert.deepEqual((await ctx.call('GET', '/api/pending')).body, { pending: [] });
  const info = await ctx.call('GET', '/api/channel');
  assert.equal(info.status, 200);
  assert.deepEqual([info.body.channel.name, info.body.channel.canPost], ['Mi canal', true]);

  const s = await ctx.call('POST', '/api/send/sticker', { to: 'canal', media: b64(fx.files['photo.jpg']) });
  assert.equal(s.status, 200);
  assert.equal(s.body.sentTo, CHANNEL);
  assert.equal(ctx.sock.out().at(-1).jid, CHANNEL);

  const created = await ctx.call('POST', '/api/sonoros', { media: b64(fx.files['clip.mp4']) });
  const before = ctx.sock.out().length;
  await ctx.call('POST', '/api/send/sonoro', { to: CHANNEL, id: created.body.sonoro.id, audio: false });
  const sent = ctx.sock.out().slice(before);
  assert.equal(sent.length, 1, 'audio:false → solo el sticker');
  assert.ok(sent[0].content.sticker);

  ctx.sock.channelRole = 'SUBSCRIBER';
  ctx.bot.channelCache = null;
  const denied = await ctx.call('POST', '/api/send/sticker', { to: 'canal', media: b64(fx.files['photo.jpg']) });
  assert.equal(denied.status, 422);
  assert.match(denied.body.error, /no es administrador/);
});
