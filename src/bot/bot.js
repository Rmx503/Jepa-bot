/**
 * Núcleo del bot: enruta mensajes, mantiene las sesiones de "sticker sonoro" a medias,
 * reproduce automáticamente el audio de los stickers sonoros y envía las respuestas.
 *
 * No depende de la conexión: recibe el socket con `attach(sock)`, así sobrevive a las
 * reconexiones y se puede probar con un socket falso.
 */
import { isJidBroadcast, isJidNewsletter, jidNormalizedUser, prepareWAMessageMedia, generateMessageIDV2, getMediaKeys, proto } from '@whiskeysockets/baileys';
import { readFile } from 'node:fs/promises';
import { streamingSidecar } from '../lib/sidecar.js';
import { RECIPE, audioBytesFor, installRawEncode, soundStickerFromParts, splitSoundSticker, stickerBytesFor } from '../lib/soundsticker.js';
import { parseFields, serializeFields } from '../lib/protowire.js';
import * as mediaLib from '../lib/media.js';
import { UserError } from '../lib/errors.js';
import { createLimiter, LruMap, Cooldown, fold, sha256b64 } from '../lib/util.js';
import { parseMessage, parseCommand, downloadMedia, isVisual, isSound, userPart } from './message.js';
import { EventBus } from '../lib/events.js';
import { isAnimatedWebp } from '../lib/webp.js';
import { shaToHex } from '../lib/store.js';
import { buildCommands } from './commands.js';
import { parseChannelRef, describeChannel } from '../lib/channel.js';
import { Capture } from '../lib/capture.js';
import { parseInviteCode } from '../lib/invite.js';
import path from 'node:path';

const CHANNEL_CACHE_MS = 10 * 60 * 1000;
// Tope para reenviar un sticker con sonido desde favoritos en iPhone: sticker + audio (el «MB» de 1 000 000 bytes).
const SOUND_STICKER_TOTAL_BYTES = 1_000_000;

const IGNORED_TYPES = new Set([
  'protocolMessage',
  'reactionMessage',
  'senderKeyDistributionMessage',
  'pollUpdateMessage',
  'messageContextInfo'
]);

export class Bot {
  constructor({ config, store, logger, download = downloadMedia, media = mediaLib, events = new EventBus() }) {
    this.config = config;
    this.events = events;
    this.store = store;
    this.log = logger;
    this.downloader = download;
    this.media = media;
    this.sock = null;
    this.cpu = createLimiter(config.maxJobs); // trabajos pesados (ffmpeg / sharp)
    this.sentIds = new LruMap(3000); // ids enviados por el bot (para ignorar su propio eco)
    this.sentCache = new LruMap(500); // contenido enviado, para reintentos de descifrado
    this.groupCache = new LruMap(300);
    this.channelCache = null; // { ref, at, info }
    this.capture = new Capture({ dir: config.dataDir ? path.join(config.dataDir, 'capturas') : null, logger });
    this.capture.onItem = () => this.#scheduleCaptureReport();
    this.captureTimer = null;
    this.pending = new Map();
    this.cooldowns = new Cooldown();
    this.startedAt = Date.now();
    this.commands = buildCommands(this);
    this.commandIndex = new Map();
    for (const cmd of this.commands) {
      for (const name of [cmd.name, ...(cmd.aliases || [])]) this.commandIndex.set(fold(name), cmd);
    }
  }

  attach(sock) {
    this.sock = sock;
  }

  get meJid() {
    return this.sock?.user?.id ? jidNormalizedUser(this.sock.user.id) : '';
  }

  get prefix() {
    return this.config.prefixes[0] || '.';
  }

  /** Para la opción `getMessage` de Baileys (reintentos cuando alguien no pudo descifrar). */
  getMessage(key) {
    return this.sentCache.get(key?.id);
  }

  /* ================================================================ */
  /* Enrutado                                                         */
  /* ================================================================ */

  async handle(msg) {
    try {
      if (this.capture.active) this.#noteCaptureArrival(msg);
      await this.#route(msg);
    } catch (err) {
      this.log.error('Error manejando mensaje:', err?.stack || err);
    }
  }

  async #route(msg) {
    if (!msg?.message || !msg.key?.remoteJid) return;
    const jid = msg.key.remoteJid;
    if (jid === 'status@broadcast' || isJidBroadcast(jid) || isJidNewsletter(jid)) return;
    if (msg.key.id && this.sentIds.has(msg.key.id)) return; // eco de algo que envió el bot
    if (this.config.sharedNumber && msg.key.fromMe) return; // lo mandó el otro asistente que usa este número

    if (this.config.enabled === false) return; // bot en pausa (desde el panel)
    const m = parseMessage(msg, this.meJid);
    if (!m.type || IGNORED_TYPES.has(m.type)) return;

    const cmd = parseCommand(m.text, this.config.prefixes);
    const def = cmd ? this.commandIndex.get(cmd.name) : null;

    // 1) ¿Es la parte que faltaba de un sticker sonoro?
    if (!def && (await this.#continuePending(m))) return;

    // 2) Comandos
    if (def) return this.#runCommand(def, m, cmd);

    // 3) Sticker con sonido vinculado → reproducir
    if (m.media?.kind === 'sticker') return this.#autoPlay(m);

    // 3b) El dueño manda por privado un link de grupo → el bot entra solo
    if (!m.isGroup && this.isOwner(m) && parseInviteCode(m.text)) {
      try {
        const g = await this.joinGroup(m.text);
        return this.reply(m, `✅ Entré al grupo *${g.subject || 'sin nombre'}*. Ahí cualquiera puede usar mis comandos (*.s*, *.sa*…).`);
      } catch (err) {
        return this.fail(m, err);
      }
    }

    // 4) En privado, foto/GIF/vídeo sin comando → sticker automático
    // Con número compartido, solo contesta a sus comandos: una foto suelta es para el otro asistente.
    if (!m.isGroup && !m.fromMe && !this.config.sharedNumber && this.config.autoStickerPrivate && ['image', 'gif', 'video'].includes(m.media?.kind)) {
      return this.#runCommand(this.commandIndex.get('s'), m, { name: 's', args: [], argText: '', auto: true });
    }
  }

  async #runCommand(def, m, cmd) {
    const owner = this.isOwner(m);
    // En grupos cualquiera puede usar los comandos (PUBLIC_GROUPS); en privado, solo el dueño si PUBLIC_MODE=false.
    if (!this.config.publicMode && !owner && !(m.isGroup && this.config.publicGroups)) return;

    // Whitelist — .s y .sa libres en grupos; comandos de admin libres para admins
    const freeInGroup = m.isGroup && ['s', 'sa', 'sticker', 'stiker', 'stk', 'st', 'sonoro', 'ssonoro', 'ss'].includes(def.name);
    const adminCmds = ['kick', 'expulsar', 'echar', 'remove', 'add', 'agregar', 'link', 'enlace', 'silenciar', 'abrir'];
    const freeAdmin = m.isGroup && adminCmds.includes(def.name) && (await this.isAdmin(m));
    if (this.config.whitelistMode && !owner && !freeInGroup && !freeAdmin) {
      const whitelist = this.store.data.whitelist || {};
      const sender = m.sender;
      if (whitelist[sender] === 'approved') {
        // OK
      } else if (whitelist[sender] === 'pending') {
        return this.reply(m, '⏳ Tu solicitud ya fue enviada. Espera aprobación del dueño.');
      } else {
        whitelist[sender] = 'pending';
        this.store.data.whitelist = whitelist;
        this.store.save();
        await this.reply(m, '📨 Solicitud de acceso enviada. Espera la aprobación del dueño.');
        const ownerJid = this.config.ownerNumbers?.[0];
        if (ownerJid) {
          const num = sender.replace('@s.whatsapp.net', '');
          await this.send(ownerJid + '@s.whatsapp.net', {
            text: `🔔 *Solicitud de acceso*
👤 Número: +${num}

Responde:
✅ .aprobar ${num}
❌ .rechazar ${num}`
          });
        }
        const esConocido = this.store.chat(m.chat)?.conocido;
        if (esConocido) return this.reply(m, '❌ El bot no está activado por el momento.');
        return;
      }
    }
    if (def.ownerOnly && !owner) return this.reply(m, '🔒 Solo el dueño del bot puede usar ese comando.');
    if (def.heavy && !owner && !this.cooldowns.take(`user:${m.sender}`, this.config.userCooldownSec)) {
      return this.react(m, '🐢');
    }
    if (def.heavy && !owner && m.isGroup && !this.cooldowns.take(`group:${m.chat}`, this.config.groupCooldownSec)) {
      return;
    }
    this.log.info(`${m.isGroup ? 'grupo' : 'privado'} ${userPart(m.senderAlt || m.sender)} → ${cmd.auto ? '(auto) ' : ''}${def.name} ${cmd.argText || ''}`.trim());
    // Marcar grupo como conocido
    if (m.isGroup) {
      const chat = this.store.chat(m.chat);
      if (!chat.conocido) {
        this.store.setChat(m.chat, { conocido: true });
        this.store.save();
      }
    }
    try {
      await def.run({ bot: this, m, ...cmd, cmd });
    } catch (err) {
      await this.fail(m, err);
    }
  }

  async fail(m, err) {
    if (err instanceof UserError) {
      await this.safe(() => this.reply(m, `⚠️ ${err.message}`));
    } else {
      this.log.error('Fallo en comando:', err?.stack || err);
      this.events.publish('error', { message: String(err?.message || err), chat: m.chat });
      await this.safe(() => this.reply(m, '❌ Algo salió mal procesando eso. Inténtalo de nuevo o con otro archivo.'));
    }
    await this.react(m, '❌');
  }

  async safe(fn) {
    try {
      return await fn();
    } catch (err) {
      this.log.warn('No se pudo enviar un mensaje:', err?.message || err);
      return null;
    }
  }

  /* ================================================================ */
  /* Envío                                                            */
  /* ================================================================ */

  async send(jid, content, options = {}) {
    if (!this.sock) throw new Error('El bot no está conectado');
    const sent = await this.sock.sendMessage(jid, content, options);
    if (sent?.key?.id) {
      this.sentIds.set(sent.key.id, true);
      if (sent.message) this.sentCache.set(sent.key.id, sent.message);
    }
    return sent;
  }

  sendOptions(m, quoted = m.msg) {
    const opts = {};
    if (quoted) opts.quoted = quoted;
    if (m.expiration) opts.ephemeralExpiration = m.expiration; // respeta los mensajes temporales del chat
    return opts;
  }

  reply(m, text) {
    return this.send(m.chat, { text }, this.sendOptions(m));
  }

  async react(m, emoji) {
    if (!this.config.reactions) return;
    await this.safe(() => this.send(m.chat, { react: { text: emoji, key: m.msg.key } }));
  }

  sendSticker(m, webp, animated, quoted = m.msg) {
    return this.sendStickerTo(m.chat, webp, animated, this.sendOptions(m, quoted));
  }

  sendVoice(m, voice, quoted = m.msg) {
    return this.sendVoiceTo(m.chat, voice, this.sendOptions(m, quoted));
  }

  /** Envía un sticker a cualquier chat (lo usan los comandos y la API). */
  sendStickerTo(jid, webp, animated, options = {}) {
    return this.send(jid, { sticker: webp, isAnimated: !!animated, width: 512, height: 512, mimetype: 'image/webp' }, options);
  }

  /** Envía una nota de voz (OGG/Opus con forma de onda) a cualquier chat. */
  async sendVoiceTo(jid, voice, options = {}) {
    if (!isJidNewsletter(jid)) await this.safe(() => this.sock.sendPresenceUpdate?.('recording', jid));
    return this.send(
      jid,
      { audio: voice.ogg, mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: voice.seconds, waveform: voice.waveform },
      options
    );
  }

  /**
   * Sube el sticker y el audio de un sticker con sonido y devuelve sus bytes ya armados
   * ({ stickerBytes, audioBytes, stickerMessage }), listos para soundStickerFromParts.
   */
  async prepareSoundStickerParts(jid, webp, animated, voice) {
    if (!this.sock?.relayMessage || !this.sock?.waUploadToServer) throw new Error('El bot no está conectado');
    const opts = { upload: this.sock.waUploadToServer, jid, mediaUploadTimeoutMs: 60_000 };
    const { stickerMessage } = await prepareWAMessageMedia(
      { sticker: webp, isAnimated: !!animated, width: 512, height: 512, mimetype: 'image/webp' },
      opts
    );
    stickerMessage.stickerSentTs = Date.now();
    // Se guarda el archivo cifrado del audio al subirlo: hace falta para su firma de streaming.
    let audioEnc = null;
    const { audioMessage } = await prepareWAMessageMedia(
      { audio: voice.ogg, mimetype: 'audio/ogg; codecs=opus', seconds: voice.seconds },
      {
        ...opts,
        upload: async (encFilePath, info) => {
          audioEnc = await readFile(encFilePath).catch(() => null);
          return this.sock.waUploadToServer(encFilePath, info);
        }
      }
    );
    if (!audioEnc || !audioMessage.mediaKey) throw new Error('No pude preparar el audio del sticker con sonido');
    audioMessage.streamingSidecar = streamingSidecar(audioEnc, await getMediaKeys(audioMessage.mediaKey, RECIPE.audioType), RECIPE.sidecar);
    return {
      stickerBytes: stickerBytesFor(proto, stickerMessage),
      audioBytes: audioBytesFor(proto, audioMessage, audioMessage.mediaKey), // RECIPE.link: la clave del mismo audio
      stickerMessage
    };
  }

  /** Manda un sticker con sonido ya armado y guarda una copia de lo enviado en data/capturas (para comparar). */
  async relaySoundSticker(jid, message, tag = 'enviado') {
    installRawEncode(proto);
    const id = generateMessageIDV2(this.sock.user?.id);
    await this.sock.relayMessage(jid, message, { messageId: id });
    this.sentIds.set(id, true);
    this.sentCache.set(id, message); // por si alguien pide reintento
    if (this.capture.dir) {
      const { mkdir, writeFile } = await import('node:fs/promises');
      await mkdir(this.capture.dir, { recursive: true, mode: 0o700 }).catch(() => {});
      await writeFile(path.join(this.capture.dir, `${Date.now()}-${tag}.bin`), Buffer.from(proto.Message.encode(message).finish()), { mode: 0o600 }).catch(() => {});
    }
    return { key: { remoteJid: jid, fromMe: true, id }, message };
  }

  /**
   * Sticker con sonido de verdad (formato nuevo de WhatsApp): un solo mensaje con el ícono de la bocina.
   * Sube el sticker y el audio y los manda juntos (lib/soundsticker.js).
   */
  async sendSoundStickerTo(jid, webp, animated, voice) {
    const parts = await this.prepareSoundStickerParts(jid, webp, animated, voice);
    return this.relaySoundSticker(jid, soundStickerFromParts(parts.stickerBytes, parts.audioBytes, parts.stickerMessage));
  }

  /** El último sticker con sonido real capturado con .captura, en partes. null si no hay. */
  async capturedSoundSticker() {
    const { readdir } = await import('node:fs/promises');
    const dir = this.capture.dir;
    const files = (await readdir(dir).catch(() => [])).filter((f) => f.endsWith('.bin') && /campos/.test(f)).sort().reverse();
    for (const f of files) {
      const parts = splitSoundSticker(proto, await readFile(path.join(dir, f)), parseFields, serializeFields);
      if (parts?.audioBytes) return parts;
    }
    return null;
  }

  /**
   * Pruebas con el sticker con sonido real capturado:
   *  - 'igual': tal cual (si este suena, el envío funciona);
   *  - 'audio': el sticker real con NUESTRO audio (el de `sha`);
   *  - 'sticker': NUESTRO sticker (el de `sha`) con el audio real.
   * El que suene dice qué parte del nuestro está mal.
   */
  async replayCapturedSoundSticker(jid, { mode = 'igual', sha = null } = {}) {
    const real = await this.capturedSoundSticker();
    if (!real) return false;
    let { stickerBytes, audioBytes, stickerMessage } = real;
    if (mode !== 'igual') {
      const entry = sha ? this.store.sound(sha) : this.store.listSounds()[0];
      if (!entry) throw new UserError('No tengo ningún sticker sonoro tuyo para mezclar. Crea uno con .sa.');
      const webp = await this.store.readSticker(entry);
      if (!webp) throw new UserError('Ese sonoro no tiene guardada la copia del sticker.');
      const ours = await this.prepareSoundStickerParts(jid, webp, isAnimatedWebp(webp), await this.store.readSoundAudio(entry));
      if (mode === 'audio') audioBytes = ours.audioBytes;
      else ({ stickerBytes, stickerMessage } = ours);
    }
    await this.relaySoundSticker(jid, soundStickerFromParts(stickerBytes, audioBytes, stickerMessage), `prueba-${mode}`);
    return true;
  }

  /**
   * ¿Nuestra receta de la firma de streaming da la misma que la del sticker real capturado? Baja su audio cifrado
   * y prueba las variantes. Devuelve el nombre de la que coincide, '' si ninguna, o null si no se pudo revisar.
   */
  async checkSidecarRecipe() {
    const { SIDECAR_VARIANTS } = await import('../lib/sidecar.js');
    const real = await this.capturedSoundSticker();
    if (!real?.audioBytes) return null;
    const audio = proto.Message.AudioMessage.decode(real.audioBytes);
    if (!audio.streamingSidecar?.length || !audio.url) return null;
    try {
      const res = await fetch(audio.url, { headers: { Origin: 'https://web.whatsapp.com' } });
      if (!res.ok) return null;
      const enc = Buffer.from(await res.arrayBuffer());
      const keys = await getMediaKeys(audio.mediaKey, 'audio');
      for (const v of Object.keys(SIDECAR_VARIANTS)) {
        if (streamingSidecar(enc, keys, v).equals(Buffer.from(audio.streamingSidecar))) return v;
      }
      return '';
    } catch {
      return null;
    }
  }

  /** ¿Se manda como sticker con sonido de WhatsApp? Siempre, salvo en canales (ahí la media no va cifrada). */
  wantsNative(jid) {
    return !isJidNewsletter(jid);
  }

  /**
   * Intenta mandar el sticker con sonido nativo. Devuelve el envío, o null si falló (y lo deja en el registro):
   * quien llama manda entonces el clásico (sticker + nota de voz).
   */
  async trySoundSticker(jid, webp, animated, voice) {
    try {
      return await this.sendSoundStickerTo(jid, webp, animated ?? isAnimatedWebp(webp), voice);
    } catch (err) {
      this.log.warn('No pude mandar el sticker con sonido nativo; mando sticker + nota de voz:', err?.message || err);
      return null;
    }
  }

  /**
   * Envía un sticker sonoro guardado: como sticker con sonido de WhatsApp (un solo mensaje) o, si no se puede,
   * sticker + su nota de voz citándolo.
   */
  async sendSonoro(jid, sha, options = {}) {
    const entry = this.store.sound(sha);
    if (!entry) throw new UserError('Ese sticker sonoro no existe.');
    const webp = await this.store.readSticker(entry);
    if (webp && options.withAudio !== false && this.wantsNative(jid)) {
      const sent = await this.trySoundSticker(jid, webp, null, await this.store.readSoundAudio(entry));
      if (sent) return entry;
    }
    // En un canal no se puede citar: van el sticker y después su nota de voz.
    const channel = isJidNewsletter(jid);
    const { withAudio = true, ...opts } = options;
    let quoted = channel ? null : opts.quoted;
    if (webp) {
      const sent = await this.sendStickerTo(jid, webp, isAnimatedWebp(webp), { ...opts });
      if (!channel) quoted = sent || quoted;
    } else if (!withAudio) {
      throw new UserError('Ese sonoro no tiene guardada la copia del sticker.');
    }
    if (withAudio) await this.sendVoiceTo(jid, await this.store.readSoundAudio(entry), { ...opts, ...(quoted ? { quoted } : { quoted: undefined }) });
    return entry;
  }

  /* ================================================================ */
  /* Grupos por link                                                  */
  /* ================================================================ */

  /**
   * Entra a un grupo con su link de invitación (https://chat.whatsapp.com/…). Devuelve { jid, subject }.
   * Si el grupo pide aprobación, queda la solicitud y se avisa.
   */
  async joinGroup(textOrLink) {
    const code = parseInviteCode(textOrLink);
    if (!code) throw new UserError('Eso no es un link de grupo de WhatsApp (https://chat.whatsapp.com/…).');
    if (!this.sock?.groupAcceptInvite) throw new UserError('El bot no está conectado a WhatsApp.');
    let subject = '';
    try {
      subject = (await this.sock.groupGetInviteInfo?.(code))?.subject || '';
    } catch (err) {
      throw new UserError(this.#inviteError(err, 'No pude leer ese link'));
    }
    let jid;
    try {
      jid = await this.sock.groupAcceptInvite(code);
    } catch (err) {
      throw new UserError(this.#inviteError(err, 'No pude entrar al grupo'));
    }
    if (!jid) throw new UserError(`Mandé la solicitud para entrar${subject ? ` a *${subject}*` : ''}: el grupo pide que un admin la apruebe.`);
    this.invalidateGroup(jid);
    this.events.publish('group.joined', { jid, subject });
    if (this.config.groupGreeting) {
      const p = this.prefix;
      await this.safe(() =>
        this.send(jid, {
          text: [
            `👋 ¡Hola! Soy *${this.config.botName}*. Hago stickers para todos:`,
            `• Manda una foto, GIF o video con *${p}s* → sticker`,
            `• Manda un video con sonido con *${p}sa* → sticker con sonido 🔈`,
            `• *${p}menu* para ver todo`
          ].join('\n')
        })
      );
    }
    return { jid, subject };
  }

  #inviteError(err, prefix) {
    const status = err?.output?.statusCode ?? err?.data ?? err?.status;
    const text = String(err?.message || '').toLowerCase();
    if (status === 409 || text.includes('conflict')) return 'Ya estoy en ese grupo.';
    if ([404, 406, 410].includes(status) || /gone|not-acceptable|item-not-found|revoked/.test(text)) {
      return `${prefix}: el link ya no sirve (caducó o lo cambiaron). Pide uno nuevo.`;
    }
    if ([401, 403].includes(status) || /not-authorized|forbidden/.test(text)) {
      return `${prefix}: no me dejan entrar (quizá me sacaron antes o el grupo está lleno).`;
    }
    return `${prefix}. Inténtalo con un link nuevo.`;
  }

  /* ================================================================ */
  /* Captura (.captura): cómo viene un formato nuevo de WhatsApp      */
  /* ================================================================ */

  /** Con .captura encendida: qué le llegó al bot en ese chat, aunque no traiga nada que se pueda capturar. */
  #noteCaptureArrival(msg) {
    if (msg?.key?.remoteJid !== this.capture.chat || (msg.key.id && this.sentIds.has(msg.key.id))) return;
    const types = Object.keys(msg.message || {}).filter((k) => k !== 'messageContextInfo');
    if (types.some((t) => t === 'conversation' || t === 'extendedTextMessage')) return; // los comandos y textos no
    const stub = msg.messageStubType ? ` · llegó vacío (stub ${msg.messageStubType}${msg.messageStubParameters?.length ? `: ${msg.messageStubParameters.join(', ')}` : ''})` : '';
    this.captureArrivals = [...(this.captureArrivals || []), `${types.join(', ') || 'sin contenido'}${stub}`].slice(-5);
    this.#scheduleCaptureReport();
  }

  #scheduleCaptureReport() {
    clearTimeout(this.captureTimer);
    // Un sticker con sonido puede llegar en varias partes: se espera un momento y se reportan juntas.
    this.captureTimer = setTimeout(() => this.safe(() => this.reportCapture()), 4000);
    this.captureTimer.unref?.();
  }

  async reportCapture() {
    const items = this.capture.take();
    const chat = this.capture.chat;
    const arrivals = this.captureArrivals || [];
    this.captureArrivals = [];
    if (!chat || (!items.length && !arrivals.length)) return;
    this.captureReported = true;
    if (!items.length) {
      await this.send(chat, { text: `📡 Me llegó: ${arrivals.join(' | ')}\nPero no traía nada nuevo que capturar. Mándale captura de esto a quien programa el bot.` });
      return;
    }
    await this.send(chat, { text: `📡 Capturé ${items.length} mensaje(s). Mándale captura de esto a quien programa el bot (no lleva datos privados):` });
    for (const [i, it] of items.entries()) {
      await this.send(chat, { text: `*${i + 1}.* ${it.kinds.join(', ')} · ${it.size} bytes\n\`\`\`\n${it.tree.slice(0, 3500)}\n\`\`\`` });
    }
  }

  /* ================================================================ */
  /* Canal de WhatsApp                                                */
  /* ================================================================ */

  /**
   * El canal configurado (CHANNEL o el ajuste `channel`): { id, name, role, canPost, subscribers }.
   * Se pregunta a WhatsApp y se guarda 10 minutos. Lanza UserError si no hay canal o no existe.
   */
  async channelInfo({ fresh = false } = {}) {
    const raw = this.config.channel || '';
    const ref = parseChannelRef(raw);
    if (!ref) {
      throw new UserError(`No hay canal configurado. Pon el enlace del canal con *${this.prefix}canal https://whatsapp.com/channel/…* (o CHANNEL en .env).`);
    }
    const c = this.channelCache;
    if (!fresh && c && c.ref === raw && Date.now() - c.at < CHANNEL_CACHE_MS) return c.info;
    if (!this.sock?.newsletterMetadata) throw new UserError('El bot no está conectado a WhatsApp.');
    let meta;
    try {
      meta = await this.sock.newsletterMetadata(ref.type, ref.key);
    } catch (err) {
      this.log.warn('No pude leer el canal:', err?.message || err);
      throw new UserError('No encontré ese canal en WhatsApp. Revisa el enlace.');
    }
    const info = describeChannel(meta);
    if (!info) throw new UserError('No encontré ese canal en WhatsApp. Revisa el enlace.');
    this.channelCache = { ref: raw, at: Date.now(), info };
    return info;
  }

  /** El canal, solo si el número del bot es administrador (si no, explica qué hacer). */
  async postableChannel() {
    let info = await this.channelInfo();
    if (!info.canPost) info = await this.channelInfo({ fresh: true }); // quizá lo acaban de hacer admin
    if (!info.canPost) {
      throw new UserError(
        `El número del bot no es administrador del canal «${info.name || info.id}». En tu teléfono: abre el canal › Info del canal › Invitar administradores › elige el número del bot. Acepta la invitación en el teléfono donde está el WhatsApp del bot y vuelve a intentarlo.`
      );
    }
    return info;
  }

  /** Publica un sticker en el canal. */
  async postStickerToChannel(webp, animated) {
    const ch = await this.postableChannel();
    const sent = await this.sendStickerTo(ch.id, webp, animated);
    this.events.publish('channel.posted', { channel: ch.id, kind: 'sticker' });
    return { channel: ch, sent };
  }

  /** Publica un sticker sonoro en el canal: el sticker y su nota de voz (o solo el sticker). */
  async postSonoroToChannel(sha, { withAudio = true } = {}) {
    const ch = await this.postableChannel();
    const entry = await this.sendSonoro(ch.id, sha, { withAudio });
    this.events.publish('channel.posted', { channel: ch.id, kind: withAudio ? 'sonoro' : 'sticker', id: shaToHex(sha) });
    return { channel: ch, entry };
  }

  /** Cambia el canal (y lo guarda como ajuste). */
  setChannel(value) {
    this.config.channel = String(value || '').trim();
    this.store.data.settings = { ...(this.store.data.settings || {}), channel: this.config.channel };
    this.store.save();
    this.channelCache = null;
  }

  /* ================================================================ */
  /* Permisos e identidad                                             */
  /* ================================================================ */

  isOwner(m) {
    if (m.fromMe) return true;
    return [m.sender, m.senderAlt].map(userPart).some((id) => id && this.config.owners.includes(id));
  }

  sameUser(m, entry) {
    const mine = new Set([m.sender, m.senderAlt].map(userPart).filter(Boolean));
    return [entry.creator, entry.creatorAlt].map(userPart).some((id) => id && mine.has(id));
  }

  async groupMetadata(jid) {
    const cached = this.groupCache.get(jid);
    if (cached && Date.now() - cached.at < 5 * 60_000) return cached.meta;
    const meta = await this.sock.groupMetadata(jid);
    this.groupCache.set(jid, { at: Date.now(), meta });
    return meta;
  }

  /** Para la opción `cachedGroupMetadata` de Baileys. */
  cachedGroupMetadata(jid) {
    return this.groupCache.get(jid)?.meta;
  }

  invalidateGroup(jid) {
    this.groupCache.delete(jid);
  }

  async isAdmin(m) {
    if (!m.isGroup) return true;
    try {
      const meta = await this.groupMetadata(m.chat);
      const ids = new Set([m.sender, m.senderAlt].filter(Boolean).map(jidNormalizedUser));
      const p = meta?.participants?.find((x) => [x.id, x.lid, x.phoneNumber, x.jid].filter(Boolean).some((j) => ids.has(jidNormalizedUser(j))));
      return !!p?.admin;
    } catch (err) {
      this.log.warn('No se pudo leer el grupo:', err?.message);
      return false;
    }
  }

  /** ¿Puede este usuario modificar/borrar este sonido? */
  async canManage(m, entry) {
    return this.isOwner(m) || this.sameUser(m, entry) || (m.isGroup && entry.chat === m.chat && (await this.isAdmin(m)));
  }

  /** Paquete/autor para un sticker. `custom` acepta "Paquete|Autor" o solo "Paquete". */
  packFor(m, custom = '') {
    const who = m.pushName || userPart(m.senderAlt || m.sender) || 'Anónimo';
    let packName = this.config.packName;
    let publisher = this.config.packAuthor;
    const text = String(custom || '').trim();
    if (text) {
      const [a, b] = text.split('|').map((s) => s.trim());
      if (b !== undefined) {
        packName = a || packName;
        publisher = b || publisher;
      } else {
        packName = a;
      }
    }
    return { packName: packName.replaceAll('{name}', who), publisher: publisher.replaceAll('{name}', who) };
  }

  autoPlayEnabled(chat) {
    return this.store.chat(chat).autoplay ?? this.config.autoPlayDefault;
  }

  download(media) {
    return this.downloader(media, { maxBytes: this.config.maxDownloadMB * 1024 * 1024 });
  }

  /* ================================================================ */
  /* Stickers sonoros                                                 */
  /* ================================================================ */

  pendingKey(m) {
    return `${m.chat}|${m.sender}`;
  }

  /** Sticker sonoro a medias que espera la otra parte (para que otro asistente en el mismo número no conteste). */
  pendingList() {
    return [...this.pending.entries()].map(([key, p]) => ({ chat: key.split('|')[0], since: p.since || null, waitingFor: p.need || null }));
  }

  startPending(m, data) {
    const key = this.pendingKey(m);
    this.clearPending(key);
    const timer = setTimeout(() => {
      if (this.pending.get(key)?.timer !== timer) return;
      this.pending.delete(key);
      
    }, this.config.pendingTimeoutSec * 1000);
    timer.unref?.();
    this.pending.set(key, { ...data, since: Date.now(), timer });
  }

  clearPending(key) {
    const p = this.pending.get(key);
    if (!p) return false;
    clearTimeout(p.timer);
    this.pending.delete(key);
    return true;
  }

  async #continuePending(m) {
    const key = this.pendingKey(m);
    const p = this.pending.get(key);
    if (!p || !m.media) return false;
    const media = m.media;
    try {
      if (p.need === 'audio' && (isSound(media) || media.kind === 'video')) {
        await this.react(m, '⏳');
        const buffer = await this.download(media);
        if (media.kind === 'video' && !(await this.media.hasAudioTrack(buffer))) {
          throw new UserError('Ese vídeo no tiene sonido 🔇 Envía otro audio (o *.cancelar*).');
        }
        this.clearPending(key);
        await this.createSonoro(m, { visual: p.visual, audio: { media, buffer }, name: p.name, mode: p.mode, long: p.long, whole: p.whole, seconds: p.seconds });
        return true;
      }
      if (p.need === 'visual' && isVisual(media)) {
        await this.react(m, '⏳');
        const visual = { media, buffer: await this.download(media) };
        this.clearPending(key);
        await this.createSonoro(m, { visual, audio: p.audio, name: p.name, mode: p.mode, long: p.long, whole: p.whole, seconds: p.seconds });
        return true;
      }
    } catch (err) {
      await this.fail(m, err);
      return true;
    }
    return false;
  }

  /**
   * Crea (o vincula) un sticker sonoro.
   *  visual: { media, buffer }  — imagen/GIF/vídeo/sticker
   *  audio:  { media, buffer }  — audio, nota de voz o vídeo con sonido
   */
  /**
   * Prepara un sticker sonoro SIN enviarlo ni guardarlo (lo usan WhatsApp y la API).
   *  visualBuffer: imagen/GIF/vídeo/sticker · audioBuffer: audio o vídeo con sonido
   *  linkSha: si se da, se vincula ese sticker existente tal cual (no se recodifica).
   */
  async makeSonoro({ visualBuffer, audioBuffer, linkSha = null, mode = 'auto', packName, publisher, long = false, whole = false, seconds = null }) {
    const cfg = this.config;
    const maxLong = seconds || cfg.soundStickerSeconds; // «.sa 30»: tope pedido
    let audioSeconds = long ? (seconds || Math.max(cfg.maxAudioSeconds, cfg.soundStickerSeconds)) : cfg.maxAudioSeconds;
    // En los stickers con sonido el audio va a 32 kbps (los de WhatsApp usan ~26): se oye igual y pesa la mitad.
    const bitrate = long ? '32k' : '64k';
    const toVoice = () =>
      this.cpu(() =>
        this.media.toVoiceNote(audioBuffer, { maxSeconds: audioSeconds, normalize: cfg.normalizeAudio, trimSilence: cfg.trimSilence, bitrate })
      );
    if (linkSha) return { sha: linkSha, webp: visualBuffer || null, animated: null, voice: await toVoice(), cut: false, linked: true };
    // El iPhone solo deja reenviar stickers con sonido de hasta ~1 MB contando el sticker Y su audio (probado: 940 KB
    // sí; 1006 KB + audio, «too large»). Se cuenta el MB como 1 000 000 bytes, se resta el audio y un margen.
    let voice = long ? await toVoice() : null;
    const total = Math.min(cfg.soundStickerKB * 1024, SOUND_STICKER_TOTAL_BYTES);
    const maxBytes = Math.max(200 * 1024, total - (voice ? voice.ogg.length : 0) - 16 * 1024);
    const st = await this.cpu(() =>
      this.media.createSticker(visualBuffer, {
        mode,
        maxSeconds: long ? maxLong : cfg.maxStickerSeconds,
        packName,
        publisher,
        emojis: ['🔊'],
        long,
        whole,
        maxBytes
      })
    );
    // Si el audio sale del mismo video y el sticker quedó más corto (no cabía), el audio se corta igual, para que
    // vayan juntos.
    const shorter = audioBuffer === visualBuffer && st.seconds && Math.ceil(st.seconds) < audioSeconds;
    if (shorter) audioSeconds = Math.ceil(st.seconds);
    if (!voice || shorter) voice = await toVoice();
    this.store.bump('stickers');
    return { sha: sha256b64(st.webp), webp: st.webp, animated: st.animated, voice, cut: !!st.cut, seconds: st.seconds, linked: false };
  }

  /** Datos públicos de un sonoro (para la API y los eventos). */
  sonoroInfo(sha, entry = this.store.sound(sha)) {
    if (!entry) return null;
    return {
      id: shaToHex(sha),
      name: entry.name,
      seconds: entry.seconds,
      plays: entry.plays || 0,
      chat: entry.chat,
      hasSticker: !!entry.sticker,
      createdAt: new Date(entry.createdAt).toISOString()
    };
  }

  async createSonoro(m, { visual, audio, name = null, mode = 'auto', long = false, whole = false, seconds = null }) {
    const cfg = this.config;
    await this.react(m, '⏳');
    const linkExisting = visual.media.kind === 'sticker' && !!visual.media.fileSha256 && (mode === 'auto' || mode === 'contain');

    if (linkExisting) {
      const existing = this.store.sound(visual.media.fileSha256);
      if (existing && !(await this.canManage(m, existing))) {
        throw new UserError('Ese sticker ya tiene un sonido de otra persona. Solo quien lo creó, un admin o el dueño del bot puede cambiarlo.');
      }
    }

    // Si vinculamos uno existente, el sticker que ya tienes en favoritos pasa a sonar tal cual.
    const made = await this.makeSonoro({
      visualBuffer: visual.buffer,
      audioBuffer: audio.buffer,
      linkSha: linkExisting ? visual.media.fileSha256 : null,
      mode,
      long,
      whole,
      seconds,
      ...this.packFor(m)
    });
    const { sha, webp, voice, cut } = made;
    await this.store.saveSound(sha, { ...voice, name, creator: m.sender, creatorAlt: m.senderAlt, chat: m.chat, webp });

    // Primero como sticker con sonido de WhatsApp (sticker y audio en un solo mensaje); si no se puede, el clásico.
    const stickerWebp = webp || visual.buffer;
    const native = stickerWebp && this.wantsNative(m.chat) ? await this.trySoundSticker(m.chat, stickerWebp, made.animated, voice) : null;
    if (!native) {
      let quoted = m.msg;
      if (!made.linked) quoted = (await this.sendSticker(m, webp, made.animated)) || m.msg;
      await this.sendVoice(m, voice, quoted);
    }
    await this.react(m, '✅');
    this.events.publish('sonoro.created', { ...this.sonoroInfo(sha), source: 'whatsapp', linked: made.linked });

    const notes = [];
    const maxV = long ? (cfg.soundStickerSeconds) : cfg.maxStickerSeconds;
    const maxA = long ? Math.max(cfg.maxAudioSeconds, cfg.soundStickerSeconds) : cfg.maxAudioSeconds;
    if (cut && !whole) {
      // Reintenta automáticamente en modo "todo"
      return this.createSonoro(m, { visual, audio, name, mode, long: true, whole: true, seconds });
    }
    if (!native && !this.autoPlayEnabled(m.chat)) {
      await this.reply(m, `ℹ️ La reproducción automática está apagada aquí (*${this.prefix}autoaudio on*).`);
    }
    return sha;
  }

  async #autoPlay(m) {
    const sha = m.media.fileSha256;
    const entry = sha && this.store.sound(sha);
    if (!entry || !this.autoPlayEnabled(m.chat)) return;
    if (!this.cooldowns.take(`play:${m.chat}`, this.config.playCooldownSec)) return;
    try {
      const voice = await this.store.readSoundAudio(entry);
      await this.sendVoice(m, voice, m.msg);
      this.store.markPlayed(sha);
      this.events.publish('sonoro.played', { id: shaToHex(sha), chat: m.chat });
    } catch (err) {
      if (err?.code === 'ENOENT') {
        this.log.warn('Audio perdido en disco, se elimina el vínculo:', entry.file);
        await this.store.removeSound(sha);
      } else {
        this.log.warn('No se pudo reproducir un sticker sonoro:', err?.message || err);
      }
    }
  }
}
