/**
 * Pruebas de integración del bot con un socket de WhatsApp simulado.
 * Ejercitan los flujos completos: comandos, sticker sonoro en 1 y 2 pasos,
 * reproducción automática, permisos y persistencia.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Bot } from '../src/bot/bot.js';
import { Store } from '../src/lib/store.js';
import { loadConfig } from '../src/config.js';
import { getWebpInfo, readStickerMetadata } from '../src/lib/webp.js';
import { sha256b64 } from '../src/lib/util.js';
import { makeFixtures } from './helpers.js';

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const GROUP = '120363000000000001@g.us';
const ANA = { jid: '111111111111111@lid', alt: '5211111111111@s.whatsapp.net', name: 'Ana' };
const BETO = { jid: '222222222222222@lid', alt: '5212222222222@s.whatsapp.net', name: 'Beto' };
const ADMIN = { jid: '333333333333333@lid', alt: '5213333333333@s.whatsapp.net', name: 'Admin' };
const OWNER = { jid: '444444444444444@lid', alt: '5219990000000@s.whatsapp.net', name: 'Dueño' };

class FakeSock {
  constructor() {
    this.user = { id: '5215550000000:7@s.whatsapp.net', name: 'Bot' };
    this.sent = [];
    this.n = 0;
    this.groups = {
      [GROUP]: {
        id: GROUP,
        participants: [
          { id: ANA.jid, phoneNumber: ANA.alt, admin: null },
          { id: BETO.jid, phoneNumber: BETO.alt, admin: null },
          { id: ADMIN.jid, phoneNumber: ADMIN.alt, admin: 'admin' }
        ]
      }
    };
  }
  async sendMessage(jid, content, opts = {}) {
    const id = `BOT${++this.n}`;
    let message;
    if (content.sticker) {
      message = { stickerMessage: { fileSha256: createHash('sha256').update(content.sticker).digest(), isAnimated: content.isAnimated, mimetype: 'image/webp', __buffer: content.sticker } };
    } else if (content.audio) message = { audioMessage: { ptt: content.ptt, seconds: content.seconds, mimetype: content.mimetype, __buffer: content.audio } };
    else if (content.image) message = { imageMessage: { __buffer: content.image } };
    else if (content.video) message = { videoMessage: { __buffer: content.video, gifPlayback: content.gifPlayback } };
    else if (content.react) message = { reactionMessage: content.react };
    else message = { conversation: content.text };
    const wa = { key: { remoteJid: jid, fromMe: true, id }, message };
    this.sent.push({ jid, content, opts, wa });
    return wa;
  }
  async sendPresenceUpdate(type, jid) {
    this.presence = [...(this.presence || []), jid];
  }
  async newsletterMetadata(type, key) {
    this.channelLookups = (this.channelLookups || 0) + 1;
    const ch = (this.channels || []).find((c) => (type === 'jid' ? c.id === key : c.invite === key));
    if (!ch) throw new Error('not found');
    return { id: ch.id, thread_metadata: { name: { text: ch.name }, subscribers_count: '12' }, viewer_metadata: { role: ch.role } };
  }
  async groupMetadata(jid) {
    return this.groups[jid];
  }
  /** Mensajes enviados (sin reacciones) desde el índice `from`. */
  out(from = 0) {
    return this.sent.slice(from).filter((s) => !s.content.react);
  }
}

// ---- constructores de mensajes entrantes ----
let seq = 0;
const image = (buf) => ({ imageMessage: { mimetype: 'image/jpeg', fileLength: buf.length, __buffer: buf } });
const video = (buf) => ({ videoMessage: { mimetype: 'video/mp4', fileLength: buf.length, __buffer: buf } });
const voice = (buf) => ({ audioMessage: { mimetype: 'audio/ogg; codecs=opus', ptt: true, fileLength: buf.length, __buffer: buf } });
const sticker = (buf) => ({ stickerMessage: { mimetype: 'image/webp', fileSha256: createHash('sha256').update(buf).digest(), __buffer: buf } });

function incoming({ chat = GROUP, user = ANA, text = '', media = null, quoted = null, fromMe = false }) {
  const isGroup = chat.endsWith('@g.us');
  const key = { remoteJid: chat, fromMe, id: `IN${++seq}` };
  if (isGroup) Object.assign(key, { participant: user.jid, participantAlt: user.alt });
  else if (!fromMe) key.remoteJidAlt = user.alt;
  const ctx = quoted ? { contextInfo: { quotedMessage: quoted, stanzaId: `Q${seq}`, participant: user.jid } } : {};
  let message;
  if (media) {
    const k = Object.keys(media)[0];
    message = { [k]: { ...media[k], ...(text ? { caption: text } : {}), ...ctx } };
  } else if (quoted) message = { extendedTextMessage: { text, ...ctx } };
  else message = { conversation: text };
  return { key, message, pushName: user.name, messageTimestamp: Math.floor(Date.now() / 1000) };
}

let fx;
let dataDir;
let sock;
let bot;
let store;

async function freshBot(env = {}) {
  dataDir = await mkdtemp(path.join(tmpdir(), 'sabot-data-'));
  const config = loadConfig({
    DATA_DIR: dataDir,
    OWNER_NUMBERS: '5219990000000',
    USER_COOLDOWN_SEC: '0',
    PLAY_COOLDOWN_SEC: '60',
    PACK_NAME: 'Pack Test',
    PACK_AUTHOR: 'por {name}',
    ...env
  });
  store = await Store.open(config.dataDir);
  sock = new FakeSock();
  bot = new Bot({ config, store, logger: silent, download: async (media) => media.node.__buffer });
  bot.attach(sock);
}

before(async () => {
  fx = await makeFixtures();
});
after(async () => {
  await fx?.cleanup();
});
beforeEach(async () => {
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
  await freshBot();
});

test('.menu responde con la ayuda', async () => {
  await bot.handle(incoming({ text: '.menu' }));
  const [reply] = sock.out();
  assert.match(reply.content.text, /Stickers con sonido/);
  assert.match(reply.content.text, /\.sa/);
});

test('.s en el pie de una foto → sticker 512×512 con paquete y autor', async () => {
  await bot.handle(incoming({ text: '.s', media: image(fx.files['photo.jpg']) }));
  const [st] = sock.out();
  assert.ok(st.content.sticker, 'envía un sticker');
  assert.equal(st.content.isAnimated, false);
  const info = getWebpInfo(st.content.sticker);
  assert.equal(info.width, 512);
  const meta = readStickerMetadata(st.content.sticker);
  assert.equal(meta.packName, 'Pack Test');
  assert.equal(meta.publisher, 'por Ana');
  assert.equal(st.opts.quoted.key.id, `IN${seq}`, 'cita el mensaje original');
  const reacts = sock.sent.filter((s) => s.content.react).map((s) => s.content.react.text);
  assert.deepEqual(reacts, ['⏳', '✅']);
});

test('.s respondiendo a un vídeo, con modo y paquete personalizado', async () => {
  await bot.handle(incoming({ text: '.s circulo Memes|Yo', quoted: video(fx.files['clip.mp4']) }));
  const [st] = sock.out();
  assert.equal(st.content.isAnimated, true);
  assert.equal(getWebpInfo(st.content.sticker).animated, true);
  assert.deepEqual([readStickerMetadata(st.content.sticker).packName, readStickerMetadata(st.content.sticker).publisher], ['Memes', 'Yo']);
});

test('.s sobre un audio explica que se use .sa', async () => {
  await bot.handle(incoming({ text: '.s', quoted: voice(fx.files['voice.ogg']) }));
  assert.match(sock.out()[0].content.text, /\.sa/);
});

test('.sa sobre un vídeo con sonido: sticker + nota de voz y luego suena al reenviarlo', async () => {
  await bot.handle(incoming({ text: '.sa risa', quoted: video(fx.files['clip.mp4']) }));
  const [st, audio, done] = sock.out();
  assert.ok(st.content.sticker);
  assert.equal(audio.content.ptt, true);
  assert.equal(audio.content.mimetype, 'audio/ogg; codecs=opus');
  assert.equal(audio.content.waveform.length, 64);
  assert.equal(audio.opts.quoted, st.wa, 'la nota de voz cita al sticker');
  assert.match(done.content.text, /Sticker sonoro listo/);

  const sha = sha256b64(st.content.sticker);
  const entry = store.sound(sha);
  assert.ok(entry, 'vínculo guardado');
  assert.equal(entry.name, 'risa');

  // Beto guarda el sticker en favoritos y lo envía: el bot reproduce el audio citándolo.
  const before = sock.sent.length;
  const resend = incoming({ user: BETO, media: sticker(st.content.sticker) });
  await bot.handle(resend);
  const [play] = sock.out(before);
  assert.equal(play.content.ptt, true);
  assert.equal(play.opts.quoted.key.id, resend.key.id);
  assert.equal(store.sound(sha).plays, 1);

  // Enfriamiento: un segundo envío inmediato no vuelve a sonar.
  const again = sock.sent.length;
  await bot.handle(incoming({ user: BETO, media: sticker(st.content.sticker) }));
  assert.equal(sock.out(again).length, 0);
});

test('.sa sobre una foto espera el audio; la nota de voz lo completa', async () => {
  await bot.handle(incoming({ text: '.sa', quoted: image(fx.files['photo.jpg']) }));
  assert.match(sock.out()[0].content.text, /envía el audio/);
  // Otro usuario mandando un audio NO completa la sesión de Ana.
  let mark = sock.sent.length;
  await bot.handle(incoming({ user: BETO, media: voice(fx.files['voice.ogg']) }));
  assert.equal(sock.out(mark).length, 0);
  mark = sock.sent.length;
  await bot.handle(incoming({ media: voice(fx.files['voice.ogg']) }));
  const [st, audio] = sock.out(mark);
  assert.ok(st.content.sticker);
  assert.equal(audio.content.ptt, true);
  assert.ok(store.sound(sha256b64(st.content.sticker)));
  assert.equal(bot.pending.size, 0);
});

test('.sa sobre un audio espera la imagen; un sticker existente se vincula sin cambiarlo', async () => {
  const existing = (await (await import('../src/lib/media.js')).createSticker(fx.files['anim.gif'])).webp;
  await bot.handle(incoming({ text: '.sa', quoted: voice(fx.files['voice.ogg']) }));
  assert.match(sock.out()[0].content.text, /envía la foto/);
  const mark = sock.sent.length;
  await bot.handle(incoming({ media: sticker(existing) }));
  const out = sock.out(mark);
  assert.equal(out.filter((s) => s.content.sticker).length, 0, 'no reenvía un sticker nuevo');
  assert.equal(out[0].content.ptt, true);
  const entry = store.sound(sha256b64(existing));
  assert.ok(entry, 'el sticker original quedó vinculado');
  assert.ok(await store.readSticker(entry), 'guarda una copia del sticker para .sonidos');
});

test('.sa sobre un vídeo sin sonido pide el audio después', async () => {
  await bot.handle(incoming({ text: '.sa', quoted: video(fx.files['silent.mp4']) }));
  assert.match(sock.out()[0].content.text, /envía el audio/);
  assert.equal(bot.pending.size, 1);
  await bot.handle(incoming({ text: '.cancelar' }));
  assert.equal(bot.pending.size, 0);
  assert.match(sock.out().at(-1).content.text, /Cancelado/);
});

test('autoaudio: en grupos solo admins; apagado no suena', async () => {
  await bot.handle(incoming({ text: '.sa', quoted: video(fx.files['clip.mp4']) }));
  const st = sock.out().find((s) => s.content.sticker);

  await bot.handle(incoming({ user: BETO, text: '.autoaudio off' }));
  assert.match(sock.out().at(-1).content.text, /solo los admins/);
  await bot.handle(incoming({ user: ADMIN, text: '.autoaudio off' }));
  assert.match(sock.out().at(-1).content.text, /ya no sonarán/);

  const mark = sock.sent.length;
  await bot.handle(incoming({ user: BETO, media: sticker(st.content.sticker) }));
  assert.equal(sock.out(mark).length, 0);
});

test('quitarsonido: otro usuario no puede, el creador sí', async () => {
  await bot.handle(incoming({ text: '.sa', quoted: video(fx.files['clip.mp4']) }));
  const st = sock.out().find((s) => s.content.sticker);
  const sha = sha256b64(st.content.sticker);
  await bot.handle(incoming({ user: BETO, text: '.quitarsonido', quoted: sticker(st.content.sticker) }));
  assert.match(sock.out().at(-1).content.text, /Solo quien lo creó/);
  assert.ok(store.sound(sha));
  await bot.handle(incoming({ text: '.quitarsonido', quoted: sticker(st.content.sticker) }));
  assert.match(sock.out().at(-1).content.text, /eliminado/);
  assert.equal(store.sound(sha), null);
});

test('.take cambia paquete/autor y el nuevo sticker conserva el sonido', async () => {
  await bot.handle(incoming({ text: '.sa', quoted: video(fx.files['clip.mp4']) }));
  const st = sock.out().find((s) => s.content.sticker);
  const mark = sock.sent.length;
  await bot.handle(incoming({ user: BETO, text: '.take Mío|Beto', quoted: sticker(st.content.sticker) }));
  const [taken, note] = sock.out(mark);
  assert.equal(readStickerMetadata(taken.content.sticker).packName, 'Mío');
  assert.equal(taken.content.isAnimated, true);
  assert.ok(store.sound(sha256b64(taken.content.sticker)));
  assert.match(note.content.text, /Conservé su sonido/);
});

test('ignora el eco de sus propios mensajes', async () => {
  await bot.handle(incoming({ text: '.sa', quoted: video(fx.files['clip.mp4']) }));
  const st = sock.out().find((s) => s.content.sticker);
  const mark = sock.sent.length;
  await bot.handle({ ...st.wa, message: sticker(st.content.sticker) });
  assert.equal(sock.out(mark).length, 0);
});

test('auto-sticker en privado, pero no en grupos', async () => {
  const PRIV = ANA.alt;
  await bot.handle(incoming({ chat: PRIV, media: image(fx.files['photo.jpg']) }));
  assert.ok(sock.out()[0].content.sticker);
  const mark = sock.sent.length;
  await bot.handle(incoming({ media: image(fx.files['photo.jpg']) }));
  assert.equal(sock.out(mark).length, 0);
});

test('modo privado: solo responde a dueños (reconocidos por número aunque lleguen con LID)', async () => {
  await rm(dataDir, { recursive: true, force: true });
  await freshBot({ PUBLIC_MODE: 'false', PUBLIC_GROUPS: 'false' });
  await bot.handle(incoming({ user: BETO, text: '.ping' }));
  assert.equal(sock.out().length, 0);
  await bot.handle(incoming({ user: OWNER, text: '.ping' }));
  assert.match(sock.out()[0].content.text, /Pong/);
});

test('.sonidos lista y reenvía el sticker con su audio', async () => {
  await bot.handle(incoming({ text: '.sa jaja', quoted: video(fx.files['clip.mp4']) }));
  const original = sock.out().find((s) => s.content.sticker).content.sticker;
  await bot.handle(incoming({ text: '.sonidos' }));
  assert.match(sock.out().at(-1).content.text, /1\. \*jaja\*/);
  const mark = sock.sent.length;
  await bot.handle(incoming({ text: '.sonidos 1' }));
  const [st, audio] = sock.out(mark);
  assert.ok(st.content.sticker.equals(original), 'reenvía exactamente el mismo sticker (mismo hash)');
  assert.equal(audio.content.ptt, true);
});

test('.toimg convierte un sticker en imagen', async () => {
  await bot.handle(incoming({ text: '.s', media: image(fx.files['photo.jpg']) }));
  const st = sock.out()[0].content.sticker;
  await bot.handle(incoming({ text: '.toimg', quoted: sticker(st) }));
  assert.ok(sock.out().at(-1).content.image);
});

test('.nota convierte un vídeo en nota de voz', async () => {
  await bot.handle(incoming({ text: '.nota', quoted: video(fx.files['clip.mp4']) }));
  const [audio] = sock.out();
  assert.equal(audio.content.ptt, true);
});

test('la base de datos persiste entre reinicios', async () => {
  await bot.handle(incoming({ text: '.sa', quoted: video(fx.files['clip.mp4']) }));
  const st = sock.out().find((s) => s.content.sticker);
  await store.flush();
  const reopened = await Store.open(dataDir);
  const entry = reopened.sound(sha256b64(st.content.sticker));
  assert.ok(entry);
  const audio = await reopened.readSoundAudio(entry);
  assert.ok(audio.ogg.length > 0);
  assert.equal(audio.waveform.length, 64);
});

test('errores inesperados no tumban el bot y avisan al usuario', async () => {
  bot.downloader = async () => {
    throw new Error('red caída');
  };
  await bot.handle(incoming({ text: '.s', media: image(fx.files['photo.jpg']) }));
  assert.match(sock.out().at(-1).content.text, /Algo salió mal/);
});

// ---- canal de WhatsApp ----
const CHANNEL = '120363999999999999@newsletter';
const INVITE = 'https://whatsapp.com/channel/0029VaAbCdEfGhIjKlMnOp12';
const DM = '5219990000000@s.whatsapp.net';

function withChannel(role = 'ADMIN') {
  sock.channels = [{ id: CHANNEL, invite: '0029VaAbCdEfGhIjKlMnOp12', name: 'Memes de Ale', role }];
}

test('.canal: sin canal lo explica; con el enlace lo guarda y lo dice', async () => {
  withChannel();
  await bot.handle(incoming({ chat: DM, user: OWNER, text: '.canal' }));
  assert.match(sock.out()[0].content.text, /No hay canal configurado/);
  const mark = sock.sent.length;
  await bot.handle(incoming({ chat: DM, user: OWNER, text: `.canal ${INVITE}` }));
  assert.match(sock.out(mark)[0].content.text, /Canal guardado: \*Memes de Ale\*/);
  assert.equal(bot.config.channel, INVITE);
  assert.equal(store.data.settings.channel, INVITE, 'se guarda como ajuste');
});

test('.canal con un enlace que no existe no cambia el canal', async () => {
  withChannel();
  await bot.handle(incoming({ chat: DM, user: OWNER, text: '.canal https://whatsapp.com/channel/0029NoExisteEsteCanal999' }));
  assert.match(sock.out()[0].content.text, /No encontré ese canal/);
  assert.equal(bot.config.channel, '');
});

test('.canal sobre una foto: hace el sticker y lo publica en el canal', async () => {
  withChannel();
  bot.setChannel(INVITE);
  await bot.handle(incoming({ chat: DM, user: OWNER, text: '.canal', quoted: image(fx.files['photo.jpg']) }));
  const [st, done] = sock.out();
  assert.equal(st.jid, CHANNEL);
  assert.ok(st.content.sticker);
  assert.equal(getWebpInfo(st.content.sticker).width, 512);
  assert.equal(st.opts.quoted, undefined, 'en un canal no se cita');
  assert.equal(done.jid, DM);
  assert.match(done.content.text, /Publiqué el sticker en \*Memes de Ale\*/);
});

test('.canal sobre un sticker sonoro publica el sticker y su audio; con «mudo» solo el sticker', async () => {
  withChannel();
  bot.setChannel(CHANNEL);
  await bot.handle(incoming({ chat: DM, user: OWNER, text: '.sa risa', quoted: video(fx.files['clip.mp4']) }));
  const webp = sock.out().find((x) => x.content.sticker).content.sticker;

  let mark = sock.sent.length;
  await bot.handle(incoming({ chat: DM, user: OWNER, text: '.canal', quoted: sticker(webp) }));
  const [st, audio, done] = sock.out(mark);
  assert.equal(st.jid, CHANNEL);
  assert.deepEqual(st.content.sticker, webp, 'el mismo sticker: sigue sonando al reenviarlo');
  assert.equal(audio.jid, CHANNEL);
  assert.equal(audio.content.ptt, true);
  assert.equal(audio.opts.quoted, undefined);
  assert.ok(!(sock.presence || []).includes(CHANNEL), 'sin «grabando…» en el canal');
  assert.match(done.content.text, /sticker sonoro/);

  mark = sock.sent.length;
  await bot.handle(incoming({ chat: DM, user: OWNER, text: '.canal mudo', quoted: sticker(webp) }));
  const out = sock.out(mark);
  assert.equal(out.filter((x) => x.jid === CHANNEL).length, 1);
  assert.ok(out[0].content.sticker);

  mark = sock.sent.length;
  await bot.handle(incoming({ chat: DM, user: OWNER, text: '.canal RISA' }));
  const byName = sock.out(mark).filter((x) => x.jid === CHANNEL);
  assert.equal(byName.length, 2, 'por nombre: sticker + audio');
});

test('.canal: si el bot no es administrador lo explica y no publica', async () => {
  withChannel('SUBSCRIBER');
  bot.setChannel(CHANNEL);
  await bot.handle(incoming({ chat: DM, user: OWNER, text: '.canal', quoted: image(fx.files['photo.jpg']) }));
  const out = sock.out();
  assert.equal(out.filter((x) => x.jid === CHANNEL).length, 0);
  assert.match(out.at(-1).content.text, /no es administrador/);
});

test('.canal es solo del dueño', async () => {
  withChannel();
  bot.setChannel(CHANNEL);
  await bot.handle(incoming({ text: '.canal', quoted: image(fx.files['photo.jpg']) }));
  const out = sock.out();
  assert.equal(out.filter((x) => x.jid === CHANNEL).length, 0);
  assert.match(out[0].content.text, /Solo el dueño/);
});

test('el canal se consulta una vez y se recuerda un rato', async () => {
  withChannel();
  bot.setChannel(CHANNEL);
  await bot.channelInfo();
  await bot.channelInfo();
  assert.equal(sock.channelLookups, 1);
  bot.setChannel(INVITE);
  await bot.channelInfo();
  assert.equal(sock.channelLookups, 2, 'al cambiar el canal se vuelve a preguntar');
});

test('número compartido: ignora lo que manda la otra sesión de la misma cuenta (fromMe)', async () => {
  await rm(dataDir, { recursive: true, force: true });
  await freshBot({ SHARED_NUMBER: 'true' });
  const DMx = '5219990000000@s.whatsapp.net';
  await bot.handle(incoming({ chat: DMx, user: OWNER, text: '.s', fromMe: true, media: image(fx.files['photo.jpg']) }));
  assert.equal(sock.out().length, 0, 'un «.s» escrito desde la otra sesión no se toma como orden');
  await bot.handle(incoming({ chat: DMx, user: OWNER, text: '.ping' }));
  assert.match(sock.out()[0].content.text, /Pong/, 'lo que manda el dueño sí');
  const mark = sock.sent.length;
  await bot.handle(incoming({ chat: DMx, user: OWNER, media: image(fx.files['photo.jpg']) }));
  await bot.handle(incoming({ chat: DMx, user: OWNER, text: 'hola, ¿cómo estás?' }));
  assert.equal(sock.out(mark).length, 0, 'sin comando no contesta: eso es para el otro asistente');
});

test('la lista de pendientes dice qué chat espera la otra parte del sonoro', async () => {
  await bot.handle(incoming({ text: '.sa', quoted: image(fx.files['photo.jpg']) }));
  const [p] = bot.pendingList();
  assert.equal(p.chat, GROUP);
  assert.equal(p.waitingFor, 'audio');
  await bot.handle(incoming({ text: '.cancelar' }));
  assert.deepEqual(bot.pendingList(), []);
});

test('.sa manda el sticker con sonido de WhatsApp en un solo mensaje; si falla, sticker + nota de voz', async () => {
  const relayed = [];
  sock.waUploadToServer = async (f, { mediaType }) => ({ mediaUrl: `https://mmg.whatsapp.net/v/${mediaType}`, directPath: `/v/t62.7114-24/1_${mediaType}abcdefghijk.enc` });
  sock.relayMessage = async (jid, message) => relayed.push({ jid, message });
  await bot.handle(incoming({ text: '.sa risa', quoted: video(fx.files['clip.mp4']) }));
  assert.equal(relayed.length, 1, 'un solo mensaje con sticker y audio');
  assert.equal(relayed[0].jid, GROUP);
  const out = sock.out();
  assert.ok(!out.some((x) => x.content.audio || x.content.sticker), 'sin sticker ni nota de voz sueltos');
  assert.match(out.at(-1).content.text, /Sticker con sonido listo/);
  assert.equal(store.listSounds().length, 1, 'queda guardado para .sonidos y .canal');

  // .sonidos 1 también lo manda nativo
  await bot.handle(incoming({ text: '.sonidos 1' }));
  assert.equal(relayed.length, 2);

  // Si el nativo falla, va el clásico.
  sock.relayMessage = async () => {
    throw new Error('rechazado');
  };
  const mark = sock.sent.length;
  await bot.handle(incoming({ text: '.sa otro', quoted: video(fx.files['clip.mp4']) }));
  const back = sock.out(mark);
  assert.ok(back.some((x) => x.content.sticker) && back.some((x) => x.content.audio), 'sticker + nota de voz');
  assert.match(back.at(-1).content.text, /Sticker sonoro listo/);
});


// ---- grupos por link ----
test('el dueño manda un link de grupo por privado y el bot entra y saluda', async () => {
  const NEW = '120363777777777777@g.us';
  sock.groupGetInviteInfo = async (code) => ({ id: NEW, subject: 'Los del barrio', code });
  sock.groupAcceptInvite = async (code) => {
    sock.joined = code;
    return NEW;
  };
  await bot.handle(incoming({ chat: DM, user: OWNER, text: 'métete aquí https://chat.whatsapp.com/AbCdEfGhIjKlMnOpQrStUv' }));
  assert.equal(sock.joined, 'AbCdEfGhIjKlMnOpQrStUv');
  const out = sock.out();
  const hello = out.find((x) => x.jid === NEW);
  assert.match(hello.content.text, /Hago stickers para todos/);
  assert.match(out.find((x) => x.jid === DM).content.text, /Entré al grupo \*Los del barrio\*/);
});

test('un link de grupo de otra persona no hace entrar al bot; los errores se explican', async () => {
  let tries = 0;
  sock.groupGetInviteInfo = async () => ({ subject: 'X' });
  sock.groupAcceptInvite = async () => {
    tries++;
    return 'x@g.us';
  };
  await bot.handle(incoming({ chat: '5212222222222@s.whatsapp.net', user: BETO, text: 'https://chat.whatsapp.com/AbCdEfGhIjKlMnOpQrStUv' }));
  assert.equal(tries, 0);
  sock.groupGetInviteInfo = async () => {
    throw Object.assign(new Error('gone'), { output: { statusCode: 410 } });
  };
  await bot.handle(incoming({ chat: DM, user: OWNER, text: '.unirse https://chat.whatsapp.com/AbCdEfGhIjKlMnOpQrStUv' }));
  assert.match(sock.out().at(-1).content.text, /ya no sirve/);
  await bot.handle(incoming({ chat: DM, user: OWNER, text: '.unirse hola' }));
  assert.match(sock.out().at(-1).content.text, /no es un link de grupo/);
});

test('en grupos cualquiera usa los comandos aunque el bot no sea público; en privado no', async () => {
  await rm(dataDir, { recursive: true, force: true });
  await freshBot({ PUBLIC_MODE: 'false' });
  await bot.handle(incoming({ user: BETO, text: '.s', media: image(fx.files['photo.jpg']) }));
  assert.ok(sock.out().some((x) => x.content.sticker), 'en el grupo sí');
  const mark = sock.sent.length;
  await bot.handle(incoming({ chat: '5212222222222@s.whatsapp.net', user: BETO, text: '.s', media: image(fx.files['photo.jpg']) }));
  assert.equal(sock.out(mark).length, 0, 'por privado no');
  await rm(dataDir, { recursive: true, force: true });
  await freshBot({ PUBLIC_MODE: 'false', PUBLIC_GROUPS: 'false' });
  await bot.handle(incoming({ user: BETO, text: '.s', media: image(fx.files['photo.jpg']) }));
  assert.equal(sock.out().length, 0, 'con PUBLIC_GROUPS=false tampoco en grupos');
});

test('.sa todo mete el video entero en 1 MB; «corto» lo deja en 10 s', async () => {
  // El video de prueba es muy cargado (testsrc2): con «todo» cabe entero en 1 MB (con menos calidad).
  await bot.handle(incoming({ text: '.sa todo', quoted: video(fx.files['long_video.mp4']) }));
  const voice1 = sock.out().find((x) => x.content.audio);
  assert.ok(voice1.content.seconds >= 11, `audio de ${voice1.content.seconds}s`);
  assert.ok(!/recorté|lo dejé en/.test(sock.out().at(-1).content.text), 'sin recorte');
  const mark = sock.sent.length;
  await bot.handle(incoming({ text: '.sa corto', quoted: video(fx.files['long_video.mp4']) }));
  const note = sock.out(mark).at(-1).content.text;
  const secs = Number(note.match(/lo dejé en (\d+)s/)?.[1]);
  assert.ok(secs > 0 && secs <= 10, note);
  assert.ok(!/audio se recortó/.test(note), 'un solo aviso de recorte');
});

test('el peso máximo del sticker con sonido es 1 MB aunque se pida más (el iPhone no reenvía los más pesados)', async () => {
  await rm(dataDir, { recursive: true, force: true });
  await freshBot({ SA_MAX_KB: '4096' });
  assert.equal(bot.config.soundStickerKB, 1024);
  await bot.handle(incoming({ chat: '5219990000000@s.whatsapp.net', user: OWNER, text: '.peso 3' }));
  assert.equal(bot.config.soundStickerKB, 1024, 'ya no hay .peso');
});

test('.sa con un número limita la duración y el aviso dice segundos y peso', async () => {
  await bot.handle(incoming({ text: '.sa 5', quoted: video(fx.files['long_video.mp4']) }));
  const note = sock.out().at(-1).content.text;
  const m = note.match(/\((\d+)s · (\d+) KB con audio\)/);
  assert.ok(m, note);
  assert.ok(Number(m[1]) <= 5, note);
  assert.ok(Number(m[2]) * 1024 <= 1_000_000, 'sticker + audio caben en 1 000 000 bytes');
});

test('.sa todo: el sticker más su audio nunca pasan de 1 000 000 bytes (lo que el iPhone deja reenviar)', async () => {
  await bot.handle(incoming({ text: '.sa todo', quoted: video(fx.files['long_video.mp4']) }));
  const entry = store.listSounds()[0];
  const webp = await store.readSticker(entry);
  const audio = await store.readSoundAudio(entry);
  assert.ok(webp.length + audio.ogg.length <= 1_000_000, `${webp.length} + ${audio.ogg.length}`);
});
