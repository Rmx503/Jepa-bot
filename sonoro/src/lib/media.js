/**
 * Conversión de medios: imágenes/GIF/vídeos → sticker WebP, sticker → imagen/vídeo,
 * cualquier audio/vídeo → nota de voz (OGG/Opus) con forma de onda.
 *
 * Todo sticker generado cumple las reglas de WhatsApp:
 *  - lienzo exacto de 512×512 (el contenido se centra con fondo transparente),
 *  - estático ≤ 100 KB, animado ≤ 500 KB y ≤ 10 s,
 *  - metadatos EXIF de paquete/autor/emojis.
 */
import sharp from 'sharp';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runFfmpeg, probe } from './ffmpeg.js';
import { getWebpInfo, isAnimatedWebp, addStickerMetadata } from './webp.js';
import { UserError } from './errors.js';

export const LIMITS = Object.freeze({
  size: 512,
  staticBytes: 100 * 1024,
  animatedBytes: 500 * 1024,
  maxAnimatedSeconds: 10,
  exifMargin: 2 * 1024
});

export const MODES = ['contain', 'crop', 'circle'];

const TRANSPARENT = { r: 0, g: 0, b: 0, alpha: 0 };
const IMAGE_FORMATS = new Set(['png', 'jpeg', 'webp', 'gif', 'bmp', 'tiff', 'avif', 'heic']);
const VIDEO_FORMATS = new Set(['mp4', 'webm', 'mkv', 'avi', '3gp']);
let animatedEncoder = 'libwebp_anim';

export function setAnimatedEncoder(name) {
  if (name) animatedEncoder = name;
}

/** Detecta el formato por los "magic bytes" (no confiamos en el mimetype). */
export function detectFormat(buf) {
  if (!buf || buf.length < 12) return 'unknown';
  const ascii = (s, e) => buf.toString('ascii', s, e);
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'wav';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'AVI ') return 'avi';
  if (buf[0] === 0x89 && ascii(1, 4) === 'PNG') return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (ascii(0, 4) === 'GIF8') return 'gif';
  if (ascii(0, 2) === 'BM') return 'bmp';
  if (ascii(0, 4) === 'II*\0' || ascii(0, 4) === 'MM\0*') return 'tiff';
  if (ascii(0, 4) === 'OggS') return 'ogg';
  if (ascii(0, 4) === 'fLaC') return 'flac';
  if (ascii(0, 3) === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) return 'mp3';
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'webm';
  if (ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12);
    if (/^(avif|avis)/.test(brand)) return 'avif';
    if (/^(heic|heix|heim|heis|mif1|msf1)/.test(brand)) return 'heic';
    if (/^(M4A |M4B |F4A )/.test(brand)) return 'm4a';
    if (/^3g/.test(brand)) return '3gp';
    return 'mp4';
  }
  return 'unknown';
}

export async function withTmp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'sabot-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Máscara circular con borde suavizado (antialias). Devuelve el canal alfa (1 byte/píxel). */
function circleAlpha(size) {
  const alpha = Buffer.alloc(size * size);
  const r = size / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x + 0.5 - r, y + 0.5 - r);
      alpha[y * size + x] = Math.round(Math.min(1, Math.max(0, r - d + 0.5)) * 255);
    }
  }
  return alpha;
}

const maskCache = new Map();
async function circleMaskPng(size, { rgba }) {
  const key = `${size}:${rgba}`;
  if (!maskCache.has(key)) {
    const alpha = circleAlpha(size);
    let png;
    if (rgba) {
      const raw = Buffer.alloc(size * size * 4, 255);
      for (let i = 0; i < alpha.length; i++) raw[i * 4 + 3] = alpha[i];
      png = await sharp(raw, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
    } else {
      png = await sharp(alpha, { raw: { width: size, height: size, channels: 1 } }).png().toBuffer();
    }
    maskCache.set(key, png);
  }
  return maskCache.get(key);
}

/* ------------------------------------------------------------------ */
/* Imágenes estáticas                                                  */
/* ------------------------------------------------------------------ */

async function renderStaticSquare(buf, mode, inner) {
  let img = sharp(buf, { animated: false, failOn: 'none', limitInputPixels: 0x3fff * 0x3fff }).rotate();
  if (mode === 'crop' || mode === 'circle') {
    // "attention" recorta enfocando la zona más llamativa (caras, objetos), no siempre el centro.
    img = img.resize(inner, inner, { fit: 'cover', position: sharp.strategy.attention });
  } else {
    img = img.resize(inner, inner, { fit: 'contain', background: TRANSPARENT });
  }
  let png = await img.ensureAlpha().png().toBuffer();
  if (mode === 'circle') {
    png = await sharp(png)
      .composite([{ input: await circleMaskPng(inner, { rgba: true }), blend: 'dest-in' }])
      .png()
      .toBuffer();
  }
  if (inner < LIMITS.size) {
    const pad = LIMITS.size - inner;
    const a = Math.floor(pad / 2);
    png = await sharp(png)
      .extend({ top: a, left: a, bottom: pad - a, right: pad - a, background: TRANSPARENT })
      .png()
      .toBuffer();
  }
  return png;
}

export async function imageToStickerWebp(buf, { mode = 'contain' } = {}) {
  const budget = LIMITS.staticBytes - LIMITS.exifMargin;
  try {
    await sharp(buf, { failOn: 'none' }).metadata();
  } catch {
    throw new UserError('No pude leer esa imagen 😕 Prueba con JPG, PNG, WEBP o GIF.');
  }
  for (const inner of [512, 448, 384]) {
    const png = await renderStaticSquare(buf, mode, inner);
    for (const quality of [92, 82, 72, 62, 52, 42, 32, 22]) {
      const webp = await sharp(png)
        .webp({ quality, alphaQuality: Math.max(60, quality), effort: 6, smartSubsample: true })
        .toBuffer();
      if (webp.length <= budget) return { webp, animated: false };
    }
  }
  throw new UserError('La imagen es demasiado compleja para caber en 100 KB.');
}

/* ------------------------------------------------------------------ */
/* Vídeos y GIF animados                                               */
/* ------------------------------------------------------------------ */

// Escalera de calidad: se baja hasta que el archivo cabe en 500 KB.
// El video siempre llena el cuadro (inner 512): para pesar menos se baja el detalle (encoger y volver a agrandar),
// nunca el tamaño en pantalla; si no, se veía chiquito en el centro con bordes transparentes.
const VIDEO_ATTEMPTS = [
  { fps: 15, quality: 70, inner: 512 },
  { fps: 15, quality: 50, inner: 512 },
  { fps: 12, quality: 40, inner: 512 },
  { fps: 12, quality: 32, inner: 512, detail: 448 },
  { fps: 12, quality: 25, inner: 512, detail: 384, seconds: 8 },
  { fps: 10, quality: 20, inner: 512, detail: 320, seconds: 7 },
  { fps: 10, quality: 15, inner: 512, detail: 256, seconds: 6 },
  { fps: 8, quality: 10, inner: 512, detail: 224, seconds: 5 },
  { fps: 8, quality: 6, inner: 512, detail: 160, seconds: 4 },
  { fps: 6, quality: 4, inner: 512, detail: 128, seconds: 3 },
  { fps: 5, quality: 2, inner: 512, detail: 96, seconds: 2 }
];

// Stickers con sonido (.sa): SIEMPRE fluidos (15 cuadros por segundo). Para caber en el peso máximo primero se baja
// la calidad y el detalle (se encoge y se vuelve a agrandar a 512: se ve más suave, pero del mismo tamaño), y si aun
// así no cabe, se acorta el sticker en vez de quitarle cuadros. Peso máximo: 1 MB (con más, el iPhone no deja
// reenviarlo desde favoritos).
export const LONG = Object.freeze({ seconds: 60, maxSeconds: 300, bytes: 1024 * 1024 });
const FLUID_FPS = 15;
function fluidAttempts() {
  const looks = [
    { quality: 45, detail: 512 },
    { quality: 32, detail: 512 },
    { quality: 24, detail: 448 },
    { quality: 18, detail: 384 },
    { quality: 14, detail: 320 },
    { quality: 12, detail: 288, fps: 12 },
    { quality: 10, detail: 256, fps: 12 }
  ];
  const out = looks.map((l) => ({ fps: FLUID_FPS, inner: 512, denoise: true, ...l }));
  return out;
}

// «.sa todo»: el video COMPLETO en 1 MB. Después de los looks fluidos, se sigue bajando detalle, calidad y al final
// cuadros por segundo, hasta que quepa entero. Se elige el primero (el de mejor calidad) que quepa.
function wholeAttempts() {
  const extra = [
    { fps: 12, quality: 8, detail: 224 },
    { fps: 10, quality: 7, detail: 192 },
    { fps: 10, quality: 5, detail: 160 },
    { fps: 8, quality: 4, detail: 144 },
    { fps: 8, quality: 3, detail: 128 },
    { fps: 6, quality: 2, detail: 112 },
    { fps: 5, quality: 1, detail: 96 },
    { fps: 4, quality: 0, detail: 80 }
  ];
  return [...fluidAttempts(), ...extra.map((l) => ({ inner: 512, denoise: true, ...l }))];
}

function videoFilterGraph({ fps, inner, mode, detail = null, denoise = false }) {
  const S = LIMITS.size;
  // «detail»: se encoge a ese tamaño y se vuelve a agrandar (menos peso, mismo tamaño en pantalla).
  const soften = detail && detail < inner ? `,scale=${detail}:${detail}:force_original_aspect_ratio=decrease,scale=iw*${inner}/${detail}:ih*${inner}/${detail}:flags=bilinear` : '';
  // Quita el ruido de cámara antes de comprimir (como el filtro de HandBrake): menos peso sin bajar la fluidez.
  const clean = denoise ? ',hqdn3d=4:3:6:4' : '';
  const fit =
    mode === 'crop' || mode === 'circle'
      ? `crop='min(iw,ih)':'min(iw,ih)',scale=${inner}:${inner}:flags=lanczos${clean}${soften}`
      : `scale=${inner}:${inner}:force_original_aspect_ratio=decrease:flags=lanczos${clean}${soften}`;
  const pad = `pad=${S}:${S}:(ow-iw)/2:(oh-ih)/2:color=black@0`;
  if (mode === 'circle') {
    return `[0:v]fps=${fps},${fit},format=rgba[v];[1:v]format=gray,scale=${inner}:${inner}[m];[v][m]alphamerge,${pad}[out]`;
  }
  return `[0:v]fps=${fps},${fit},format=rgba,${pad}[out]`;
}

export async function videoFileToStickerWebp(file, dir, { mode = 'contain', maxSeconds = LIMITS.maxAnimatedSeconds, duration = null, long = false, maxBytes = null, whole = false } = {}) {
  const budget = (long ? maxBytes || LONG.bytes : LIMITS.animatedBytes) - LIMITS.exifMargin;
  const limitSeconds = Math.min(maxSeconds, long ? LONG.maxSeconds : LIMITS.maxAnimatedSeconds);
  const out = path.join(dir, 'sticker.webp');
  let maskFile = null;
  if (mode === 'circle') {
    maskFile = path.join(dir, 'mask.png');
    await writeFile(maskFile, await circleMaskPng(LIMITS.size, { rgba: false }));
  }
  const encode = async (attempt, seconds) => {
    const args = ['-y', '-t', String(seconds), '-i', file];
    if (maskFile) args.push('-i', maskFile);
    args.push(
      '-filter_complex', videoFilterGraph({ ...attempt, mode }),
      '-map', '[out]',
      '-an',
      '-c:v', animatedEncoder,
      '-lossless', '0',
      '-quality', String(attempt.quality),
      '-compression_level', '5',
      '-loop', '0',
      '-f', 'webp',
      out
    );
    await runFfmpeg(args, { timeoutMs: 120_000 + seconds * 6000 });
    return readFile(out);
  };
  const done = (webp, seconds) => ({
    webp,
    animated: true,
    cut: duration != null && duration > seconds + 1, // menos de 1 s de diferencia no cuenta como recorte
    seconds: Math.min(seconds, duration ?? seconds)
  });

  if (long) {
    // Fluido siempre: misma cantidad de cuadros por segundo; se baja calidad/detalle y, si no alcanza, se acorta.
    // Para no tardar, cada «look» se mide con un pedacito de 6 s y se calcula cuánto pesaría completo (el peso crece
    // casi parejo con la duración); solo se codifica completo lo que debería caber.
    const full = Math.min(limitSeconds, duration ?? limitSeconds);
    const sample = Math.min(6, full);
    const looks = whole ? wholeAttempts() : fluidAttempts();
    let best = null; // { look, perSecond }
    for (let i = 0; i < looks.length; i++) {
      const perSecond = (await encode(looks[i], sample)).length / sample;
      best = { look: looks[i], perSecond };
      if (perSecond * full <= budget * 0.95) {
        // Debería caber entero: se confirma con el video completo (si no, se sigue bajando).
        if (!whole) break;
        const webp = await encode(looks[i], full);
        if (webp.length <= budget) return done(webp, full);
      } else if (perSecond * full > budget * 3 && i < looks.length - 2) {
        i++; // muy lejos: salta un escalón para no tardar
      }
    }
    let seconds = Math.max(2, Math.min(full, Math.floor((budget * 0.92) / best.perSecond)));
    for (let tries = 0; tries < 5 && seconds >= 2; tries++) {
      const webp = await encode(best.look, seconds);
      if (webp.length <= budget) return done(webp, seconds);
      seconds = Math.floor(seconds * Math.min(0.9, (budget * 0.92) / webp.length));
    }
    // Nunca se queda en error: si ni así cabe, se hace como un sticker normal (10 s, 500 KB).
    const short = await videoFileToStickerWebp(file, dir, { mode, maxSeconds: LIMITS.maxAnimatedSeconds, duration, long: false });
    return { ...short, cut: duration != null ? duration > short.seconds + 1 : short.cut };
  }

  let smallest = null;
  for (let i = 0; i < VIDEO_ATTEMPTS.length; i++) {
    const attempt = VIDEO_ATTEMPTS[i];
    const seconds = Math.min(limitSeconds, attempt.seconds ?? limitSeconds);
    const webp = await encode(attempt, seconds);
    if (!smallest || webp.length < smallest.length) smallest = webp;
    if (webp.length <= budget) return done(webp, seconds);
    // Si quedó muy lejos del límite, saltamos un escalón para ahorrar tiempo.
    if (webp.length > budget * 2.2 && i < VIDEO_ATTEMPTS.length - 2) i++;
  }
  throw new UserError(`No logré comprimir el vídeo por debajo de ${(budget / 1024 + 2) | 0} KB (mínimo ${(smallest.length / 1024) | 0} KB). Prueba con un clip más corto o más simple.`);
}

/** WebP animado de entrada (p. ej. un sticker animado) → sticker válido. */
async function animatedWebpToSticker(buf, mode) {
  const info = getWebpInfo(buf);
  const meta = await sharp(buf, { animated: true }).metadata();
  const delays = meta.delay || [];
  let pages = meta.pages || 1;
  let total = 0;
  for (let i = 0; i < delays.length; i++) {
    total += delays[i] || 0;
    if (total > LIMITS.maxAnimatedSeconds * 1000) {
      pages = Math.max(1, i);
      break;
    }
  }
  const already = info.width === LIMITS.size && info.height === LIMITS.size && buf.length <= LIMITS.animatedBytes - LIMITS.exifMargin;
  if (mode === 'contain' && already && pages === (meta.pages || 1)) return { webp: buf, animated: true };
  const budget = LIMITS.animatedBytes - LIMITS.exifMargin;
  for (const quality of [75, 60, 45, 32, 20, 10]) {
    const webp = await sharp(buf, { animated: true, pages })
      .resize(LIMITS.size, LIMITS.size, { fit: mode === 'contain' ? 'contain' : 'cover', background: TRANSPARENT })
      .webp({ quality, effort: 5, loop: 0 })
      .toBuffer();
    if (webp.length <= budget) return { webp, animated: true };
  }
  throw new UserError('Ese sticker animado es demasiado pesado para recomprimirlo.');
}

/**
 * Crea un sticker listo para enviar a partir de cualquier imagen, GIF, vídeo o sticker.
 * @returns {Promise<{webp: Buffer, animated: boolean, cut?: boolean}>}
 */
export async function createSticker(buf, { mode = 'auto', maxSeconds = LIMITS.maxAnimatedSeconds, packName = '', publisher = '', emojis, packId, long = false, maxBytes = null, whole = false } = {}) {
  const fmt = detectFormat(buf);
  // «auto»: videos y GIF llenan todo el cuadro, centrados (así el sticker se ve grande en el chat); fotos y
  // stickers se ven completos. «completo» (contain) deja el video entero con bordes transparentes.
  if (mode === 'auto') mode = fmt === 'gif' || VIDEO_FORMATS.has(fmt) ? 'crop' : 'contain';
  if (!MODES.includes(mode)) mode = 'contain';
  let result;
  if (fmt === 'webp') {
    result = isAnimatedWebp(buf) ? await animatedWebpToSticker(buf, mode) : await imageToStickerWebp(buf, { mode });
  } else if (fmt === 'gif') {
    const meta = await sharp(buf, { animated: true }).metadata().catch(() => ({ pages: 1 }));
    result = (meta.pages || 1) > 1 ? await mediaToAnimated(buf, { mode, maxSeconds, long, maxBytes, whole }) : await imageToStickerWebp(buf, { mode });
  } else if (IMAGE_FORMATS.has(fmt)) {
    result = await imageToStickerWebp(buf, { mode });
  } else if (VIDEO_FORMATS.has(fmt)) {
    result = await mediaToAnimated(buf, { mode, maxSeconds, long, maxBytes, whole });
  } else {
    // Formato desconocido: probamos como imagen y luego como vídeo.
    const isImage = await sharp(buf, { failOn: 'none' }).metadata().then(() => true, () => false);
    result = isImage ? await imageToStickerWebp(buf, { mode }) : await mediaToAnimated(buf, { mode, maxSeconds, long, maxBytes, whole });
  }
  const webp = addStickerMetadata(result.webp, { packName, publisher, emojis, packId });
  return { ...result, webp };
}

async function mediaToAnimated(buf, opts) {
  return withTmp(async (dir) => {
    const file = path.join(dir, 'input');
    await writeFile(file, buf);
    const info = await probe(file);
    if (!info.hasVideo) {
      if (info.hasAudio) throw new UserError('Eso es un audio 🎵, no tiene imagen. Para un sticker sonoro usa *.sa* (mira el *.menu*).');
      throw new UserError('No reconozco ese archivo como imagen ni como vídeo 😕');
    }
    return videoFileToStickerWebp(file, dir, { ...opts, duration: info.duration });
  });
}

/* ------------------------------------------------------------------ */
/* Sticker → imagen / vídeo                                            */
/* ------------------------------------------------------------------ */

export async function stickerToMedia(webp) {
  if (detectFormat(webp) !== 'webp') throw new UserError('Eso no parece un sticker.');
  if (!isAnimatedWebp(webp)) {
    const jpeg = await sharp(webp).flatten({ background: '#ffffff' }).jpeg({ quality: 92 }).toBuffer();
    return { kind: 'image', buffer: jpeg };
  }
  return withTmp(async (dir) => {
    const gifFile = path.join(dir, 'in.gif');
    const mp4File = path.join(dir, 'out.mp4');
    const gif = await sharp(webp, { animated: true }).flatten({ background: '#ffffff' }).gif().toBuffer();
    await writeFile(gifFile, gif);
    await runFfmpeg([
      '-y', '-i', gifFile,
      '-movflags', '+faststart',
      '-pix_fmt', 'yuv420p',
      '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
      '-an', mp4File
    ]);
    return { kind: 'video', buffer: await readFile(mp4File) };
  });
}

/* ------------------------------------------------------------------ */
/* Audio → nota de voz                                                 */
/* ------------------------------------------------------------------ */

/** 64 barras 0–100, el formato de forma de onda de las notas de voz de WhatsApp. */
export function computeWaveform(pcm, bars = 64) {
  const n = Math.floor(pcm.length / 2);
  const values = new Array(bars).fill(0);
  if (n > 0) {
    const block = Math.max(1, Math.floor(n / bars));
    for (let i = 0; i < bars; i++) {
      let sum = 0;
      let count = 0;
      for (let j = 0; j < block; j++) {
        const idx = i * block + j;
        if (idx >= n) break;
        sum += Math.abs(pcm.readInt16LE(idx * 2));
        count++;
      }
      values[i] = count ? sum / count : 0;
    }
  }
  const max = Math.max(...values);
  return Uint8Array.from(values.map((v) => (max > 0 ? Math.round((v / max) * 100) : 0)));
}

/**
 * Convierte cualquier audio o vídeo con sonido en una nota de voz de WhatsApp
 * (OGG/Opus mono 48 kHz) + duración + forma de onda.
 */
export async function toVoiceNote(buf, { maxSeconds = 30, normalize = true, trimSilence = true, bitrate = '64k' } = {}) {
  return withTmp(async (dir) => {
    const input = path.join(dir, 'input');
    const out = path.join(dir, 'voice.ogg');
    await writeFile(input, buf);
    const info = await probe(input);
    if (!info.hasAudio) throw new UserError('Ese archivo no tiene sonido 🔇');
    // Orden importante: en ffmpeg 6.x "silenceremove" seguido de "loudnorm" puede colgarse
    // con algunas entradas Opus; normalizar primero y recortar después funciona siempre.
    const filters = [];
    if (normalize) filters.push('loudnorm=I=-16:TP=-1.5:LRA=11');
    filters.push('aresample=48000');
    if (trimSilence) filters.push('silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.05');
    const encode = (af) =>
      runFfmpeg(
        [
          '-y', '-i', input,
          '-map', '0:a:0', '-vn',
          ...(af ? ['-af', af] : []),
          '-t', String(maxSeconds),
          '-ac', '1', '-ar', '48000',
          '-c:a', 'libopus', '-b:a', bitrate, '-vbr', 'on', '-application', 'voip',
          '-map_metadata', '-1',
          '-f', 'ogg', out
        ],
        { timeoutMs: 60_000 + maxSeconds * 1000 }
      );
    try {
      await encode(filters.join(','));
    } catch {
      await encode(null); // red de seguridad: conversión directa sin filtros
    }
    const ogg = await readFile(out);
    const { stdout: pcm } = await runFfmpeg(['-i', out, '-ac', '1', '-ar', '8000', '-f', 's16le', '-acodec', 'pcm_s16le', 'pipe:1']);
    const samples = Math.floor(pcm.length / 2);
    if (samples < 800) throw new UserError('El audio quedó vacío (¿solo silencio?) 🔇');
    return {
      ogg,
      seconds: Math.max(1, Math.round(samples / 8000)),
      waveform: computeWaveform(pcm),
      cut: info.duration != null && info.duration > maxSeconds + 0.5
    };
  });
}

/** ¿El buffer (vídeo o audio) tiene pista de audio? */
export async function hasAudioTrack(buf) {
  return withTmp(async (dir) => {
    const file = path.join(dir, 'input');
    await writeFile(file, buf);
    return (await probe(file)).hasAudio;
  });
}
