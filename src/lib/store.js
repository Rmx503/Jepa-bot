/**
 * Base de datos JSON muy simple con escrituras atómicas (archivo temporal + rename).
 *
 * Guarda:
 *  - sounds: hash SHA-256 del sticker (base64, igual que `fileSha256` de WhatsApp) → audio vinculado
 *  - chats:  ajustes por chat (reproducción automática on/off)
 *  - stats:  contadores
 * Los audios (OGG/Opus) se guardan en <dataDir>/sounds/.
 */
import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

const EMPTY = () => ({ version: 1, sounds: {}, chats: {}, stats: { stickers: 0, sonoros: 0, plays: 0 } });

export const shaToHex = (sha) => Buffer.from(sha, 'base64').toString('hex');
export const hexToSha = (hex) => (/^[0-9a-f]{64}$/i.test(hex) ? Buffer.from(hex, 'hex').toString('base64') : null);

export class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'db.json');
    this.soundsDir = path.join(dir, 'sounds');
    this.data = EMPTY();
    this.saveTimer = null;
    this.writing = Promise.resolve();
  }

  static async open(dir) {
    const store = new Store(dir);
    await mkdir(store.soundsDir, { recursive: true });
    try {
      const parsed = JSON.parse(await readFile(store.file, 'utf8'));
      store.data = { ...EMPTY(), ...parsed, stats: { ...EMPTY().stats, ...(parsed.stats || {}) } };
    } catch (err) {
      if (err.code !== 'ENOENT') {
        // Archivo corrupto: lo apartamos en vez de perderlo.
        const backup = `${store.file}.corrupt-${Date.now()}`;
        await rename(store.file, backup).catch(() => {});
      }
    }
    return store;
  }

  /* ---------------- sonidos ---------------- */

  sound(sha) {
    return (sha && this.data.sounds[sha]) || null;
  }

  async saveSound(sha, { ogg, seconds, waveform, name, creator, creatorAlt, chat, webp }) {
    const old = this.sound(sha);
    const file = `${shaToHex(sha)}.ogg`;
    await writeFile(path.join(this.soundsDir, file), ogg);
    let sticker = old?.sticker || null;
    if (webp) {
      sticker = `${shaToHex(sha)}.webp`;
      await writeFile(path.join(this.soundsDir, sticker), webp);
    }
    this.data.sounds[sha] = {
      file,
      sticker,
      seconds,
      waveform: Buffer.from(waveform).toString('base64'),
      name: name || null,
      creator,
      creatorAlt: creatorAlt || null,
      chat,
      plays: old?.plays || 0,
      createdAt: Date.now()
    };
    if (old && old.file !== file) await this.#unlinkIfOrphan(old.file);
    if (!old) this.bump('sonoros');
    this.save();
    return this.data.sounds[sha];
  }

  /** Vincula otro sticker (otro hash) al mismo audio, p. ej. tras cambiarle paquete/autor. */
  async copySound(fromSha, toSha, webp, extra = {}) {
    const src = this.sound(fromSha);
    if (!src || fromSha === toSha) return null;
    let sticker = null;
    if (webp) {
      sticker = `${shaToHex(toSha)}.webp`;
      await writeFile(path.join(this.soundsDir, sticker), webp);
    }
    this.data.sounds[toSha] = { ...src, ...extra, sticker, plays: 0, createdAt: Date.now() };
    this.save();
    return this.data.sounds[toSha];
  }

  async readSticker(entry) {
    if (!entry?.sticker) return null;
    return readFile(path.join(this.soundsDir, entry.sticker)).catch(() => null);
  }

  async readSoundAudio(entry) {
    const ogg = await readFile(path.join(this.soundsDir, entry.file));
    return { ogg, seconds: entry.seconds, waveform: new Uint8Array(Buffer.from(entry.waveform, 'base64')) };
  }

  async removeSound(sha) {
    const entry = this.sound(sha);
    if (!entry) return false;
    delete this.data.sounds[sha];
    await this.#unlinkIfOrphan(entry.file);
    if (entry.sticker) await unlink(path.join(this.soundsDir, entry.sticker)).catch(() => {});
    this.save();
    return true;
  }

  async #unlinkIfOrphan(file) {
    const used = Object.values(this.data.sounds).some((s) => s.file === file);
    if (!used) await unlink(path.join(this.soundsDir, file)).catch(() => {});
  }

  listSounds(filter = () => true) {
    return Object.entries(this.data.sounds)
      .filter(([, s]) => filter(s))
      .map(([sha, s]) => ({ sha, ...s }))
      .sort((a, b) => b.plays - a.plays || b.createdAt - a.createdAt);
  }

  markPlayed(sha) {
    const s = this.sound(sha);
    if (s) s.plays = (s.plays || 0) + 1;
    this.bump('plays');
  }

  /* ---------------- chats y estadísticas ---------------- */

  chat(jid) {
    return this.data.chats[jid] || {};
  }

  setChat(jid, patch) {
    this.data.chats[jid] = { ...this.chat(jid), ...patch };
    this.save();
  }

  bump(stat, n = 1) {
    this.data.stats[stat] = (this.data.stats[stat] || 0) + n;
    this.save();
  }

  /* ---------------- persistencia ---------------- */

  save() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush().catch(() => {});
    }, 500);
    this.saveTimer.unref?.();
  }

  flush() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    const json = JSON.stringify(this.data, null, 2);
    this.writing = this.writing.then(async () => {
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, json);
      await rename(tmp, this.file);
    });
    return this.writing;
  }
}
