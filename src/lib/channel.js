/**
 * Canal de WhatsApp (en Baileys, «newsletter»). El canal se configura con su enlace
 * (https://whatsapp.com/channel/…) o con su JID (…@newsletter). Para publicar, el número
 * del bot tiene que ser administrador del canal: WhatsApp no deja publicar a los seguidores.
 */
const JID = /^\d{5,30}@newsletter$/;
const INVITE_URL = /^(?:https?:\/\/)?(?:www\.)?whatsapp\.com\/channel\/([A-Za-z0-9_-]{10,60})\/?(?:[?#].*)?$/i;
const INVITE_CODE = /^[A-Za-z0-9_-]{20,60}$/;

/** «enlace», «código» o «…@newsletter» → { type: 'invite' | 'jid', key }. null si no es un canal. */
export function parseChannelRef(input) {
  const s = String(input ?? '').trim();
  if (!s) return null;
  if (JID.test(s)) return { type: 'jid', key: s };
  const url = s.match(INVITE_URL);
  if (url) return { type: 'invite', key: url[1] };
  if (INVITE_CODE.test(s)) return { type: 'invite', key: s };
  return null;
}

export const isChannelJid = (jid) => JID.test(String(jid ?? ''));

/** Metadatos de Baileys → lo que necesita el bot: id, nombre y si puede publicar. */
export function describeChannel(meta) {
  if (!meta || typeof meta.id !== 'string') return null;
  const thread = meta.thread_metadata || meta.threadMetadata || {};
  const viewer = meta.viewer_metadata || meta.viewerMetadata || {};
  const rawName = thread.name?.text ?? thread.name ?? meta.name ?? '';
  const role = String(viewer.role || meta.role || '').toUpperCase();
  const subscribers = Number(thread.subscribers_count ?? meta.subscribers);
  return {
    id: meta.id,
    name: typeof rawName === 'string' ? rawName : '',
    role: role || 'DESCONOCIDO',
    canPost: role === 'OWNER' || role === 'ADMIN',
    subscribers: Number.isFinite(subscribers) ? subscribers : null
  };
}
