/**
 * Ajustes que se pueden cambiar en caliente (desde la API / el panel AlexRPJ).
 * Se validan con una lista blanca y se guardan en data/db.json para sobrevivir a reinicios.
 */
import { parseChannelRef } from './lib/channel.js';

const bool = () => (v) => (typeof v === 'boolean' ? { ok: v } : { error: 'debe ser true o false' });
const int = (min, max) => (v) =>
  Number.isInteger(v) && v >= min && v <= max ? { ok: v } : { error: `debe ser un entero entre ${min} y ${max}` };
const str = (min, max) => (v) =>
  typeof v === 'string' && v.trim().length >= min && v.length <= max ? { ok: v.trim() } : { error: `debe ser texto de ${min} a ${max} caracteres` };

const SCHEMA = {
  enabled: bool(), // false = el bot ignora todos los mensajes (pausa)
  botName: str(1, 40),
  packName: str(0, 60),
  packAuthor: str(0, 60),
  publicMode: bool(),
  autoStickerPrivate: bool(),
  autoPlayDefault: bool(),
  reactions: bool(),
  normalizeAudio: bool(),
  trimSilence: bool(),
  maxStickerSeconds: int(1, 10),
  maxAudioSeconds: int(1, 600),
  soundStickerSeconds: int(10, 300),
  pendingTimeoutSec: int(15, 3600),
  playCooldownSec: int(0, 3600),
  userCooldownSec: int(0, 3600),
  prefixes: (v) =>
    Array.isArray(v) && v.length >= 1 && v.length <= 6 && v.every((p) => typeof p === 'string' && p.length >= 1 && p.length <= 3 && !/\s/.test(p))
      ? { ok: [...new Set(v)] }
      : { error: 'lista de 1 a 6 prefijos de 1 a 3 caracteres sin espacios' },
  channel: (v) =>
    typeof v === 'string' && v.length <= 300 && (!v.trim() || parseChannelRef(v))
      ? { ok: v.trim() }
      : { error: 'enlace del canal (https://whatsapp.com/channel/…), su JID (…@newsletter) o vacío para quitarlo' },
  owners: (v) =>
    Array.isArray(v) && v.length <= 20 && v.every((n) => typeof n === 'string' && /^\d{8,15}$/.test(n))
      ? { ok: [...new Set(v)] }
      : { error: 'lista de números (solo dígitos con código de país, 8 a 15 cifras)' }
};

export const EDITABLE_KEYS = Object.keys(SCHEMA);

/** Valida un objeto parcial. Devuelve { values, errors } (las claves desconocidas son error). */
export function validateSettings(patch) {
  const values = {};
  const errors = {};
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { values, errors: { _: 'se esperaba un objeto JSON' } };
  for (const [key, value] of Object.entries(patch)) {
    const check = SCHEMA[key];
    if (!check) {
      errors[key] = 'ajuste desconocido o no editable';
      continue;
    }
    const r = check(value);
    if ('error' in r) errors[key] = r.error;
    else values[key] = r.ok;
  }
  return { values, errors };
}

export function publicSettings(config) {
  return Object.fromEntries(EDITABLE_KEYS.map((k) => [k, config[k]]));
}

/** Aplica los ajustes guardados en la base de datos al arrancar (ignora los inválidos). */
export function applyStoredSettings(config, store) {
  const { values } = validateSettings(store.data.settings || {});
  Object.assign(config, values);
  return values;
}

/** Cambia ajustes en caliente y los persiste. */
export function updateSettings(config, store, patch) {
  const { values, errors } = validateSettings(patch);
  if (Object.keys(errors).length) return { errors };
  Object.assign(config, values);
  store.data.settings = { ...(store.data.settings || {}), ...values };
  store.save();
  return { settings: publicSettings(config) };
}
