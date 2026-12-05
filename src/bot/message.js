/** Lectura de los mensajes de Baileys en una forma cómoda para los comandos. */
import { normalizeMessageContent, getContentType, isJidGroup, jidNormalizedUser, downloadContentFromMessage } from '@whiskeysockets/baileys';
import { UserError } from '../lib/errors.js';
import { fold } from '../lib/util.js';

const MEDIA_NODES = {
  imageMessage: 'image',
  videoMessage: 'video',
  ptvMessage: 'video',
  stickerMessage: 'sticker',
  audioMessage: 'audio',
  documentMessage: 'document'
};

/**
 * Describe el medio que trae un contenido de mensaje.
 * kind: image | gif | video | sticker | audio | voice | document
 */
export function getMedia(content) {
  if (!content) return null;
  for (const [key, mediaType] of Object.entries(MEDIA_NODES)) {
    const node = content[key];
    if (!node) continue;
    let kind = mediaType;
    if (key === 'videoMessage' && node.gifPlayback) kind = 'gif';
    if (key === 'audioMessage') kind = node.ptt ? 'voice' : 'audio';
    if (key === 'documentMessage') {
      const mt = String(node.mimetype || '').toLowerCase();
      if (mt === 'image/gif') kind = 'gif';
      else if (mt.startsWith('image/')) kind = 'image';
      else if (mt.startsWith('video/')) kind = 'video';
      else if (mt.startsWith('audio/')) kind = 'audio';
    }
    return {
      kind,
      key,
      mediaType,
      node,
      mimetype: node.mimetype || '',
      fileLength: Number(node.fileLength || 0),
      seconds: Number(node.seconds || 0),
      isAnimated: !!node.isAnimated,
      fileSha256: node.fileSha256 && node.fileSha256.length ? Buffer.from(node.fileSha256).toString('base64') : null
    };
  }
  return null;
}

export const isVisual = (media) => !!media && ['image', 'gif', 'video', 'sticker'].includes(media.kind);
export const isSound = (media) => !!media && ['audio', 'voice'].includes(media.kind);

function textOf(content, type) {
  if (!content) return '';
  if (typeof content.conversation === 'string' && content.conversation) return content.conversation;
  const node = type ? content[type] : null;
  if (node && typeof node === 'object') return node.text || node.caption || '';
  return '';
}

/** Convierte un WAMessage en un objeto con lo necesario para el bot. */
export function parseMessage(msg, meJid = '') {
  const content = normalizeMessageContent(msg.message);
  const type = getContentType(content);
  const node = type && content ? content[type] : null;
  const ctx = node && typeof node === 'object' ? node.contextInfo || null : null;
  const chat = msg.key.remoteJid;
  const isGroup = !!isJidGroup(chat);
  const fromMe = !!msg.key.fromMe;
  let sender;
  let senderAlt;
  if (isGroup) {
    sender = msg.key.participant || msg.participant || '';
    senderAlt = msg.key.participantAlt || '';
  } else if (fromMe) {
    sender = meJid;
    senderAlt = '';
  } else {
    sender = chat;
    senderAlt = msg.key.remoteJidAlt || '';
  }
  let quoted = null;
  if (ctx?.quotedMessage) {
    const qContent = normalizeMessageContent(ctx.quotedMessage);
    quoted = {
      content: qContent,
      media: getMedia(qContent),
      text: textOf(qContent, getContentType(qContent)),
      id: ctx.stanzaId,
      participant: ctx.participant
    };
  }
  return {
    msg,
    content,
    type,
    text: textOf(content, type).trim(),
    chat,
    isGroup,
    fromMe,
    sender: sender ? jidNormalizedUser(sender) : '',
    senderAlt: senderAlt ? jidNormalizedUser(senderAlt) : '',
    pushName: msg.pushName || '',
    media: getMedia(content),
    quoted,
    expiration: ctx?.expiration || 0
  };
}

/** Separa prefijo, comando y argumentos. Devuelve null si no es un comando. */
export function parseCommand(text, prefixes) {
  if (!text) return null;
  const prefix = prefixes.find((p) => text.startsWith(p));
  if (!prefix) return null;
  const rest = text.slice(prefix.length).trim();
  if (!rest) return null;
  const [rawName] = rest.split(/\s+/, 1);
  const argText = rest.slice(rawName.length).trim();
  return { prefix, name: fold(rawName), args: argText ? argText.split(/\s+/) : [], argText };
}

/** Usuario "corto" (número o LID sin dominio) para comparar identidades. */
export const userPart = (jid) => (jid ? String(jid).split('@')[0].split(':')[0] : '');

/** Descarga un medio comprobando antes el tamaño declarado y luego el real. */
export async function downloadMedia(media, { maxBytes }) {
  if (media.fileLength && media.fileLength > maxBytes) {
    throw new UserError(`El archivo pesa demasiado (máx. ${Math.round(maxBytes / 1024 / 1024)} MB).`);
  }
  const type = media.mediaType === 'document' ? 'document' : media.key === 'ptvMessage' ? 'ptv' : media.mediaType;
  let stream;
  try {
    stream = await downloadContentFromMessage(media.node, type);
  } catch (err) {
    throw new UserError('No pude descargar ese archivo de WhatsApp (puede que haya expirado). Reenvíalo e inténtalo de nuevo.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > maxBytes) {
      stream.destroy();
      throw new UserError(`El archivo pesa demasiado (máx. ${Math.round(maxBytes / 1024 / 1024)} MB).`);
    }
    chunks.push(chunk);
  }
  if (!size) throw new UserError('El archivo llegó vacío, reenvíalo por favor.');
  return Buffer.concat(chunks);
}
