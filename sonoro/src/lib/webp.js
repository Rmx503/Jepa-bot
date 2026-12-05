/**
 * Manipulación del contenedor RIFF/WebP en JavaScript puro (sin dependencias nativas).
 *
 * Sirve para:
 *  - leer dimensiones y saber si un WebP es animado,
 *  - insertar/reemplazar el chunk EXIF con los metadatos de sticker que lee WhatsApp
 *    (nombre del paquete, autor, emojis),
 *  - leer esos metadatos de un sticker recibido.
 *
 * Especificación del contenedor: https://developers.google.com/speed/webp/docs/riff_container
 */

const FLAG_ANIMATION = 0x02;
const FLAG_EXIF = 0x08;
const FLAG_ALPHA = 0x10;

export class WebpError extends Error {}

/** Divide un WebP en sus chunks. Devuelve [{ fourcc, data }]. */
export function parseWebp(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 20) throw new WebpError('Archivo WebP vacío o demasiado pequeño');
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') {
    throw new WebpError('No es un archivo WebP válido');
  }
  const riffEnd = Math.min(buf.length, 8 + buf.readUInt32LE(4));
  const chunks = [];
  let off = 12;
  while (off + 8 <= riffEnd) {
    const fourcc = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const start = off + 8;
    const end = start + size;
    if (end > buf.length) throw new WebpError(`Chunk ${fourcc} truncado`);
    chunks.push({ fourcc, data: buf.subarray(start, end) });
    off = end + (size & 1); // los chunks se rellenan a tamaño par
  }
  if (!chunks.length) throw new WebpError('WebP sin chunks');
  return chunks;
}

function chunkBuffer({ fourcc, data }) {
  const header = Buffer.alloc(8);
  header.write(fourcc, 0, 4, 'ascii');
  header.writeUInt32LE(data.length, 4);
  return data.length & 1 ? Buffer.concat([header, data, Buffer.alloc(1)]) : Buffer.concat([header, data]);
}

/** Reconstruye un WebP a partir de chunks. */
export function buildWebp(chunks) {
  const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), ...chunks.map(chunkBuffer)]);
  const header = Buffer.alloc(8);
  header.write('RIFF', 0, 4, 'ascii');
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

/** Dimensiones (y si trae alfa) leyendo VP8X, VP8 o VP8L. */
export function getWebpInfo(buf) {
  const chunks = parseWebp(buf);
  const vp8x = chunks.find((c) => c.fourcc === 'VP8X');
  const animated = chunks.some((c) => c.fourcc === 'ANIM' || c.fourcc === 'ANMF') || (!!vp8x && (vp8x.data[0] & FLAG_ANIMATION) !== 0);
  if (vp8x) {
    return {
      width: 1 + vp8x.data.readUIntLE(4, 3),
      height: 1 + vp8x.data.readUIntLE(7, 3),
      alpha: (vp8x.data[0] & FLAG_ALPHA) !== 0,
      animated,
      hasExif: chunks.some((c) => c.fourcc === 'EXIF'),
      chunks
    };
  }
  const vp8 = chunks.find((c) => c.fourcc === 'VP8 ');
  if (vp8) {
    const d = vp8.data;
    if (d.length < 10 || d[3] !== 0x9d || d[4] !== 0x01 || d[5] !== 0x2a) throw new WebpError('Bitstream VP8 inválido');
    return {
      width: d.readUInt16LE(6) & 0x3fff,
      height: d.readUInt16LE(8) & 0x3fff,
      alpha: chunks.some((c) => c.fourcc === 'ALPH'),
      animated: false,
      hasExif: chunks.some((c) => c.fourcc === 'EXIF'),
      chunks
    };
  }
  const vp8l = chunks.find((c) => c.fourcc === 'VP8L');
  if (vp8l) {
    const d = vp8l.data;
    if (d.length < 5 || d[0] !== 0x2f) throw new WebpError('Bitstream VP8L inválido');
    const bits = d.readUInt32LE(1);
    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >>> 14) & 0x3fff) + 1,
      alpha: ((bits >>> 28) & 1) === 1,
      animated: false,
      hasExif: chunks.some((c) => c.fourcc === 'EXIF'),
      chunks
    };
  }
  throw new WebpError('WebP sin datos de imagen');
}

export function isAnimatedWebp(buf) {
  try {
    return getWebpInfo(buf).animated;
  } catch {
    return false;
  }
}

/**
 * Inserta (o reemplaza) el chunk EXIF. Si el archivo es un WebP "simple" (sin VP8X)
 * se crea el chunk VP8X necesario para que el EXIF sea válido.
 */
export function setExif(buf, exifPayload) {
  const info = getWebpInfo(buf);
  const chunks = info.chunks.filter((c) => c.fourcc !== 'EXIF');
  let vp8x = chunks.find((c) => c.fourcc === 'VP8X');
  if (!vp8x) {
    const data = Buffer.alloc(10);
    if (info.alpha) data[0] |= FLAG_ALPHA;
    data.writeUIntLE(info.width - 1, 4, 3);
    data.writeUIntLE(info.height - 1, 7, 3);
    vp8x = { fourcc: 'VP8X', data };
    chunks.unshift(vp8x);
  } else {
    vp8x.data = Buffer.from(vp8x.data); // copia: no mutamos el buffer original
  }
  vp8x.data[0] |= FLAG_EXIF;
  // Orden exigido por la especificación: ... datos de imagen, EXIF, XMP
  const exifChunk = { fourcc: 'EXIF', data: exifPayload };
  const xmpIndex = chunks.findIndex((c) => c.fourcc === 'XMP ');
  if (xmpIndex >= 0) chunks.splice(xmpIndex, 0, exifChunk);
  else chunks.push(exifChunk);
  return buildWebp(chunks);
}

/**
 * Bloque EXIF con el JSON de metadatos que WhatsApp muestra al abrir un sticker.
 * Estructura TIFF little-endian con una sola entrada (tag 0x5741, tipo UNDEFINED)
 * cuyo valor es el JSON, colocado en el desplazamiento 22 (el formato que leen
 * los clientes de WhatsApp en Android, iOS y Web).
 */
export function buildStickerExif({ packName = '', publisher = '', packId, emojis = [] } = {}) {
  const json = {
    'sticker-pack-id': packId || `sab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    'sticker-pack-name': String(packName).slice(0, 128),
    'sticker-pack-publisher': String(publisher).slice(0, 128),
    emojis: emojis.length ? emojis.slice(0, 3) : ['😀']
  };
  const jsonBuf = Buffer.from(JSON.stringify(json), 'utf8');
  const head = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, // "II*\0" TIFF little-endian
    0x08, 0x00, 0x00, 0x00, // offset del IFD0
    0x01, 0x00, // 1 entrada
    0x41, 0x57, // tag 0x5741
    0x07, 0x00, // tipo UNDEFINED
    0x00, 0x00, 0x00, 0x00, // longitud del JSON (se rellena abajo)
    0x16, 0x00, 0x00, 0x00 // offset del valor = 22
  ]);
  head.writeUInt32LE(jsonBuf.length, 14);
  return Buffer.concat([head, jsonBuf]);
}

/** Añade los metadatos de sticker (paquete/autor/emojis) a un WebP. */
export function addStickerMetadata(webp, meta) {
  return setExif(webp, buildStickerExif(meta));
}

/** Lee los metadatos de sticker de un WebP. Devuelve null si no hay. */
export function readStickerMetadata(webp) {
  let chunks;
  try {
    chunks = parseWebp(webp);
  } catch {
    return null;
  }
  const exif = chunks.find((c) => c.fourcc === 'EXIF');
  if (!exif) return null;
  const text = exif.data.toString('utf8');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const json = JSON.parse(text.slice(start, end + 1));
    return {
      packId: json['sticker-pack-id'],
      packName: json['sticker-pack-name'],
      publisher: json['sticker-pack-publisher'],
      emojis: json.emojis || []
    };
  } catch {
    return null;
  }
}
