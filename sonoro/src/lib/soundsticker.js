/**
 * Stickers con sonido de verdad: el formato nuevo de WhatsApp (noviembre de 2026), un solo mensaje con el ícono de
 * la bocina, en vez de sticker + nota de voz.
 *
 * Baileys todavía no conoce este formato. Lo armamos a mano con lo que mostró .captura de uno real:
 *
 *   Message {
 *     35  messageContextInfo { … messageSecret }
 *     134 (nuevo) {                          ← como FutureProofMessage: { 1: Message }
 *       1 Message {
 *         26 stickerMessage {                 ← el sticker de siempre (url, claves, image/webp, isAnimated…)
 *           26 (nuevo) audioMessage {         ← su audio: audio/ogg; codecs=opus, seconds, claves propias
 *             17 contextInfo { 74 (nuevo) { 1: 1, 2: la clave del mismo audio (su mediaKey) } }
 *           }
 *         }
 *       }
 *     }
 *   }
 *
 * Como protobufjs no puede escribir campos que no conoce, los campos nuevos se escriben como bytes ya armados y
 * se pegan al final del mensaje (protobuf admite los campos en cualquier orden).
 */
import { randomBytes } from 'node:crypto';

/**
 * LA RECETA FIJA, la de la prueba 3 que sonó y se guardó en favoritos con su audio en un iPhone (29 nov 2026):
 *  - el audio se cifra y se sube como «audio» (no ptt), sin forma de onda;
 *  - el campo 74 del contextInfo del audio lleva { 1: 1, 2: la mediaKey del mismo audio };
 *  - la firma de streaming (campo 18) es la receta «ivBody» de sidecar.js.
 * No se cambia sin volver a probar con .prueba en un teléfono.
 */
export const RECIPE = Object.freeze({ audioType: 'audio', link: 'audiokey', sidecar: 'ivBody' });

export const SOUND_STICKER_FIELD = 134; // Message: el envoltorio nuevo
export const STICKER_AUDIO_FIELD = 26; // StickerMessage: el audio
export const AUDIO_LINK_FIELD = 74; // ContextInfo del audio: { 1: 1, 2: huella }

/** Campos crudos que se agregan al codificar un mensaje: [{ n, bytes }]. */
export const RAW_FIELDS = Symbol.for('sticker-sonoro-bot.rawFields');

function varint(n) {
  const out = [];
  let v = BigInt(n);
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
  return Buffer.from(out);
}

/** Un campo de bytes (tipo 2): etiqueta + largo + contenido. */
export function lenField(n, bytes) {
  const body = Buffer.from(bytes);
  return Buffer.concat([varint((n << 3) | 2), varint(body.length), body]);
}

/** Un campo numérico (tipo 0). */
export function varintField(n, value) {
  return Buffer.concat([varint(n << 3), varint(value)]);
}

let installedEncode = false;

/** Hace que proto.Message.encode escriba también los campos crudos de RAW_FIELDS (una sola vez). */
export function installRawEncode(proto) {
  if (installedEncode || !proto?.Message?.encode) return;
  const original = proto.Message.encode;
  proto.Message.encode = function encodeWithRawFields(message, writer) {
    const w = original.call(this, message, writer);
    const extra = message?.[RAW_FIELDS];
    if (Array.isArray(extra)) for (const f of extra) w.uint32(((f.n << 3) | 2) >>> 0).bytes(f.bytes);
    return w;
  };
  installedEncode = true;
}

/** Los bytes del audio de un sticker con sonido (AudioMessage + el campo 74 en su contextInfo). */
export function audioBytesFor(proto, audioMessage, link) {
  const audio = { ...audioMessage };
  delete audio.ptt;
  delete audio.waveform;
  delete audio.contextInfo;
  return Buffer.concat([
    Buffer.from(proto.Message.AudioMessage.encode(proto.Message.AudioMessage.fromObject(audio)).finish()),
    ...(link ? [lenField(17, lenField(AUDIO_LINK_FIELD, Buffer.concat([varintField(1, 1), lenField(2, link)])))] : [])
  ]);
}

/** Los bytes del sticker sin su audio. */
export function stickerBytesFor(proto, stickerMessage) {
  return Buffer.from(proto.Message.StickerMessage.encode(proto.Message.StickerMessage.fromObject(stickerMessage)).finish());
}

/**
 * El mensaje listo para sock.relayMessage a partir de los bytes del sticker (sin audio) y los del audio.
 * `stickerMessage` es solo para que Baileys sepa que es un sticker (tipo «media»).
 */
export function soundStickerFromParts(stickerBytes, audioBytes, stickerMessage) {
  const sticker = Buffer.concat([Buffer.from(stickerBytes), lenField(STICKER_AUDIO_FIELD, audioBytes)]);
  const wrapper = lenField(1, lenField(26, sticker)); // { 1: Message { 26: stickerMessage } }
  // Baileys decide el tipo del envío («media», «sticker») mirando message.stickerMessage. Se le deja ver el
  // sticker por el prototipo (protobufjs solo escribe propiedades propias), así no sale repetido fuera del envoltorio.
  const view = Object.create({ stickerMessage });
  view.messageContextInfo = { messageSecret: randomBytes(32) };
  view[RAW_FIELDS] = [{ n: SOUND_STICKER_FIELD, bytes: wrapper }];
  return view;
}

/**
 * Arma el mensaje del sticker con sonido a partir del sticker y el audio ya subidos a WhatsApp
 * (los objetos que devuelve prepareWAMessageMedia). Devuelve un objeto para sock.relayMessage.
 *
 * `link` va en el contextInfo del audio: en uno real es la clave del mismo audio (mediaKey).
 */
export function buildSoundStickerMessage(proto, { stickerMessage, audioMessage, link }) {
  return soundStickerFromParts(stickerBytesFor(proto, stickerMessage), audioBytesFor(proto, audioMessage, link), stickerMessage);
}

/** Del mensaje crudo de un sticker con sonido: { stickerBytes (sin audio), audioBytes, stickerMessage }. */
export function splitSoundSticker(proto, raw, parseFields, serializeFields) {
  const top = parseFields(raw);
  const wrap = top.find((f) => f.n === SOUND_STICKER_FIELD && f.type === 'bytes');
  if (!wrap) return null;
  const inner = parseFields(wrap.value).find((f) => f.n === 1 && f.type === 'bytes');
  const sticker = inner && parseFields(inner.value).find((f) => f.n === 26 && f.type === 'bytes');
  if (!sticker) return null;
  const fields = parseFields(sticker.value);
  const audio = fields.find((f) => f.n === STICKER_AUDIO_FIELD && f.type === 'bytes');
  return {
    stickerBytes: serializeFields(fields.filter((f) => f !== audio)),
    audioBytes: audio ? Buffer.from(audio.value) : null,
    stickerMessage: proto.Message.decode(inner.value).stickerMessage
  };
}
