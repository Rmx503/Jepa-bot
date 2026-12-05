/** Links de invitación a grupos de WhatsApp: https://chat.whatsapp.com/<código>. */
const INVITE = /(?:https?:\/\/)?chat\.whatsapp\.com\/(?:invite\/)?([A-Za-z0-9]{18,32})/i;

/** El código del primer link de grupo que aparezca en el texto, o null. */
export function parseInviteCode(text) {
  const m = String(text ?? '').match(INVITE);
  return m ? m[1] : null;
}

/** ¿El texto es solo un link de grupo (con algo de espacio alrededor)? */
export function isOnlyInvite(text) {
  const t = String(text ?? '').trim();
  return !!parseInviteCode(t) && t.replace(INVITE, '').trim().length === 0;
}
