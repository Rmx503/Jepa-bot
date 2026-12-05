/**
 * Captura de stickers para estudiar formatos nuevos de WhatsApp (los stickers con sonido de noviembre de 2026).
 *
 * Solo funciona mientras el dueño la activa con .captura (unos minutos). Mientras tanto, cada mensaje que Baileys
 * descifra y que trae un sticker o un mensaje asociado se guarda tal cual en data/capturas/ (solo legible por el
 * bot) y se describe con protowire.js, sin datos privados. Los demás mensajes (textos, fotos…) nunca se guardan.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe } from './protowire.js';

const WATCH = /"(stickerMessage|associatedChildMessage|messageAssociation|lottieStickerMessage|stickerPackMessage)"/;

export class Capture {
  constructor({ dir, now = Date.now, logger = null } = {}) {
    this.dir = dir;
    this.now = now;
    this.log = logger;
    this.until = 0;
    this.chat = null;
    this.items = [];
    this.onItem = null;
    this.encode = null; // proto.Message.encode(m).finish(): para notar campos que Baileys no conoce
  }

  start(chat, ms = 3 * 60 * 1000) {
    this.chat = chat;
    this.until = this.now() + ms;
    this.items = [];
  }

  stop() {
    this.until = 0;
  }

  get active() {
    return this.now() < this.until;
  }

  /** Lo llama el gancho de Baileys con los bytes descifrados y el mensaje ya leído. */
  consider(raw, decoded) {
    if (!this.active || !raw?.length) return;
    let json = '';
    try {
      json = JSON.stringify(decoded?.toJSON ? decoded.toJSON() : decoded);
    } catch {
      return;
    }
    const kinds = [...new Set([...json.matchAll(new RegExp(WATCH, 'g'))].map((x) => x[1]))];
    // Un formato nuevo trae campos que Baileys no conoce y tira al leer: al volver a escribirlo, faltan bytes.
    let unknown = 0;
    try {
      if (this.encode) unknown = raw.length - this.encode(decoded).length;
    } catch {
      unknown = 0;
    }
    if (unknown > 0) kinds.push(`campos nuevos (${unknown} bytes)`);
    if (!kinds.length) return;
    let tree;
    try {
      tree = describe(Buffer.from(raw));
    } catch (err) {
      tree = `(no pude leerlo: ${err.message})`;
    }
    const item = { at: this.now(), kinds, size: raw.length, tree, raw: Buffer.from(raw) };
    this.items.push(item);
    if (this.items.length > 10) this.items.shift();
    this.#save(item);
    this.onItem?.(item);
  }

  take() {
    const items = this.items;
    this.items = [];
    return items;
  }

  async #save(item) {
    if (!this.dir) return;
    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      const base = path.join(this.dir, `${item.at}-${item.kinds.join('+').replace(/[^\w+]+/g, '_')}`);
      await writeFile(`${base}.bin`, item.raw, { mode: 0o600 });
      await writeFile(`${base}.txt`, item.tree, { mode: 0o600 });
    } catch (err) {
      this.log?.warn?.('No pude guardar la captura:', err?.message || err);
    }
  }
}

let target = null; // la captura que mira el gancho (la última instalada)

/**
 * Engancha proto.Message.decode de Baileys (una sola vez) para que la captura vea los bytes de cada mensaje.
 * Si algo falla dentro del gancho, el mensaje se lee igual que siempre.
 */
export function installCapture(proto, capture) {
  if (!proto?.Message?.decode) return false;
  capture.encode = (m) => proto.Message.encode(m).finish();
  const first = target === null;
  target = capture;
  if (!first) return true;
  const original = proto.Message.decode;
  proto.Message.decode = function decodeWithCapture(input, length) {
    const msg = original.call(this, input, length);
    if (target?.active && input instanceof Uint8Array && length === undefined) {
      try {
        target.consider(input, msg);
      } catch {
        /* la captura nunca rompe la lectura */
      }
    }
    return msg;
  };
  return true;
}
