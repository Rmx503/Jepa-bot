/**
 * Cliente para controlar Sticker Sonoro Bot desde AlexRPJ (navegador o Node 18+).
 * Cópialo a tu proyecto. Sin dependencias.
 *
 *   import { StickerBotClient } from './alexrpj-client.js';
 *   const bot = new StickerBotClient({ baseUrl: 'https://bot.tudominio.com', token: '<API_TOKEN>' });
 *   const estado = await bot.status();
 *
 * ⚠️ Si lo usas directamente en el navegador, el token queda visible para quien abra el panel.
 *    Lo más seguro es llamarlo desde el backend de AlexRPJ y que el navegador hable con tu backend.
 */
export class StickerBotClient {
  constructor({ baseUrl, token }) {
    if (!baseUrl || !token) throw new Error('baseUrl y token son obligatorios');
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = token;
  }

  async #request(method, path, body, { raw = false } = {}) {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {})
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      throw Object.assign(new Error(err.error || `HTTP ${res.status}`), { status: res.status, details: err.details });
    }
    return raw ? res.blob() : res.json();
  }

  /** Convierte File/Blob (navegador) o Buffer/Uint8Array (Node) a base64. */
  static async toBase64(file) {
    if (typeof file === 'string') return file;
    if (typeof Buffer !== 'undefined' && (Buffer.isBuffer(file) || file instanceof Uint8Array)) return Buffer.from(file).toString('base64');
    const bytes = new Uint8Array(await file.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }

  // ---- estado y vinculación ----
  status() { return this.#request('GET', '/api/status'); } // incluye `qr` mientras no esté vinculado
  requestPairingCode(phone) { return this.#request('POST', '/api/pairing-code', { phone }); }

  // ---- ajustes ----
  settings() { return this.#request('GET', '/api/settings'); }
  updateSettings(patch) { return this.#request('PATCH', '/api/settings', patch); }
  pause() { return this.updateSettings({ enabled: false }); }
  resume() { return this.updateSettings({ enabled: true }); }

  // ---- chats ----
  groups() { return this.#request('GET', '/api/groups'); }
  chats() { return this.#request('GET', '/api/chats'); }
  setAutoplay(jid, autoplay) { return this.#request('PATCH', `/api/chats/${encodeURIComponent(jid)}`, { autoplay }); }

  // ---- stickers sonoros ----
  sonoros(chat) { return this.#request('GET', `/api/sonoros${chat ? `?chat=${encodeURIComponent(chat)}` : ''}`); }
  sonoroAudio(id) { return this.#request('GET', `/api/sonoros/${id}/audio`, undefined, { raw: true }); } // Blob audio/ogg
  sonoroSticker(id) { return this.#request('GET', `/api/sonoros/${id}/sticker`, undefined, { raw: true }); } // Blob image/webp
  renameSonoro(id, name) { return this.#request('PATCH', `/api/sonoros/${id}`, { name }); }
  deleteSonoro(id) { return this.#request('DELETE', `/api/sonoros/${id}`); }

  /** media: imagen/GIF/vídeo · audio: opcional si media es un vídeo con sonido · to: opcional, lo envía al crearlo */
  async createSonoro({ media, audio, name, mode, to, pack, author }) {
    return this.#request('POST', '/api/sonoros', {
      media: await StickerBotClient.toBase64(media),
      ...(audio ? { audio: await StickerBotClient.toBase64(audio) } : {}),
      name, mode, to, pack, author
    });
  }

  // ---- enviar ----
  sendText(to, text) { return this.#request('POST', '/api/send/text', { to, text }); }
  sendSonoro(to, id, { audio = true } = {}) { return this.#request('POST', '/api/send/sonoro', { to, id, audio }); }

  // ---- tu canal de WhatsApp (el bot debe ser administrador) ----
  channel() { return this.#request('GET', '/api/channel'); }
  setChannel(link) { return this.updateSettings({ channel: link }); }
  postSonoroToChannel(id, opts) { return this.sendSonoro('canal', id, opts); }
  postStickerToChannel(media, opts) { return this.sendSticker('canal', media, opts); }
  async sendSticker(to, media, { mode, pack, author } = {}) {
    return this.#request('POST', '/api/send/sticker', { to, media: await StickerBotClient.toBase64(media), mode, pack, author });
  }

  /**
   * Eventos en vivo (QR nuevo, conectado, sonoro creado…). Devuelve una función para cerrar.
   *   const stop = bot.onEvents((evt) => console.log(evt.type, evt.data));
   */
  onEvents(callback, { onError } = {}) {
    const controller = new AbortController();
    let lastId = 0;
    const run = async () => {
      while (!controller.signal.aborted) {
        try {
          const res = await fetch(`${this.baseUrl}/api/events`, {
            headers: { authorization: `Bearer ${this.token}`, ...(lastId ? { 'last-event-id': String(lastId) } : {}) },
            signal: controller.signal
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let cut;
            while ((cut = buffer.indexOf('\n\n')) >= 0) {
              const block = buffer.slice(0, cut);
              buffer = buffer.slice(cut + 2);
              const data = block.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('\n');
              if (!data) continue;
              const evt = JSON.parse(data);
              lastId = evt.id;
              callback(evt);
            }
          }
        } catch (err) {
          if (controller.signal.aborted) return;
          onError?.(err);
        }
        await new Promise((r) => setTimeout(r, 5000)); // reconexión
      }
    };
    run();
    return () => controller.abort();
  }
}
