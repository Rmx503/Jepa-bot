/** Utilidades pequeñas: limitador de concurrencia, caché LRU y enfriamientos. */
import { createHash } from 'node:crypto';

/** SHA-256 en base64: el mismo formato que `fileSha256` de los mensajes de WhatsApp. */
export const sha256b64 = (buf) => createHash('sha256').update(buf).digest('base64');

/** Ejecuta como máximo `max` tareas pesadas (ffmpeg/sharp) a la vez. */
export function createLimiter(max) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || !queue.length) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve()
      .then(fn)
      .then(resolve, reject)
      .finally(() => {
        active--;
        next();
      });
  };
  const run = (fn, notify) =>
    new Promise((resolve, reject) => {
      if (notify && queue.length >= 1) notify(queue.length + 1);
      queue.push({ fn, resolve, reject });
      next();
    });
  run.pending = () => queue.length;
  run.active = () => active;
  return run;
}

export class LruMap {
  constructor(max = 500) {
    this.max = max;
    this.map = new Map();
  }
  get(key) {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }
  has(key) {
    return this.map.has(key);
  }
  set(key, value) {
    this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
    return this;
  }
  delete(key) {
    return this.map.delete(key);
  }
}

/** Devuelve true si la clave está libre (y la marca), false si sigue enfriándose. */
export class Cooldown {
  constructor() {
    this.until = new Map();
  }
  take(key, seconds) {
    const now = Date.now();
    const until = this.until.get(key) || 0;
    if (until > now) return false;
    this.until.set(key, now + seconds * 1000);
    if (this.until.size > 5000) {
      for (const [k, t] of this.until) if (t <= now) this.until.delete(k);
    }
    return true;
  }
  remaining(key) {
    return Math.max(0, ((this.until.get(key) || 0) - Date.now()) / 1000);
  }
}

export const formatBytes = (n) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

export const formatDuration = (ms) => {
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return [d && `${d}d`, h && `${h}h`, `${m}m`].filter(Boolean).join(' ');
};

/** Quita tildes y pasa a minúsculas (para comandos como .círculo / .circulo). */
export const fold = (s) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
