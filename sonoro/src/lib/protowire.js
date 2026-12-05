/**
 * Lee un mensaje protobuf sin conocer su esquema y lo describe campo por campo. Sirve para ver cómo viene un
 * formato nuevo de WhatsApp que Baileys todavía no conoce (por ejemplo, los stickers con sonido).
 *
 * La descripción no lleva datos privados: los bytes (claves, huellas) se muestran solo con su tamaño, las
 * direcciones como <url> o <ruta> y los textos largos se cortan.
 */

function readVarint(buf, pos) {
  let result = 0n;
  let shift = 0n;
  for (let i = 0; i < 10; i++) {
    if (pos >= buf.length) throw new Error('varint cortado');
    const b = buf[pos++];
    result |= BigInt(b & 0x7f) << shift;
    if (!(b & 0x80)) return [result, pos];
    shift += 7n;
  }
  throw new Error('varint demasiado largo');
}

/** Campos de un mensaje: [{ n, type: 'varint'|'fixed64'|'fixed32'|'bytes', value }]. Lanza si no es protobuf válido. */
export function parseFields(buf) {
  const fields = [];
  let pos = 0;
  while (pos < buf.length) {
    const [tag, p1] = readVarint(buf, pos);
    pos = p1;
    const n = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (n < 1 || n > 536870911) throw new Error('campo inválido');
    if (wire === 0) {
      const [v, p2] = readVarint(buf, pos);
      pos = p2;
      fields.push({ n, type: 'varint', value: v });
    } else if (wire === 1) {
      if (pos + 8 > buf.length) throw new Error('fixed64 cortado');
      fields.push({ n, type: 'fixed64', value: buf.subarray(pos, pos + 8) });
      pos += 8;
    } else if (wire === 2) {
      const [len, p2] = readVarint(buf, pos);
      pos = p2;
      const end = pos + Number(len);
      if (end > buf.length) throw new Error('bytes cortados');
      fields.push({ n, type: 'bytes', value: buf.subarray(pos, end) });
      pos = end;
    } else if (wire === 5) {
      if (pos + 4 > buf.length) throw new Error('fixed32 cortado');
      fields.push({ n, type: 'fixed32', value: buf.subarray(pos, pos + 4) });
      pos += 4;
    } else {
      throw new Error(`tipo de campo ${wire} no soportado`);
    }
  }
  return fields;
}

const PRINTABLE = /^[\p{L}\p{N}\p{P}\p{S}\p{Zs}\n]*$/u;

function asText(bytes) {
  if (!bytes.length) return '';
  const s = Buffer.from(bytes).toString('utf8');
  if (s.includes('�') || !PRINTABLE.test(s)) return null;
  return s;
}

function asMessage(bytes) {
  if (bytes.length < 2) return null;
  try {
    const fields = parseFields(bytes);
    return fields.length ? fields : null;
  } catch {
    return null;
  }
}

// De una dirección o ruta de WhatsApp solo se muestra el tipo de archivo («/v/t62.7117-24»): el resto identifica
// el archivo y no se enseña.
function mediaKind(p) {
  const m = String(p).match(/^\/(?:v|o1\/v)\/(t\d+\.\d+-\d+)\//);
  return m ? ` ${m[1]}` : '';
}

function showText(s) {
  if (/^https?:\/\//i.test(s)) {
    let kind = '';
    try {
      kind = mediaKind(new URL(s).pathname);
    } catch {
      kind = '';
    }
    return `<url${kind}>`;
  }
  if (/^\/[a-z0-9]/i.test(s) && s.length > 20) return `<ruta${mediaKind(s)}>`;
  if (/^[A-Za-z0-9+/=_-]{24,}$/.test(s)) return `<texto ${s.length}>`; // huellas o claves en texto
  return JSON.stringify(s.length > 40 ? `${s.slice(0, 40)}…` : s);
}

/** Árbol legible: «26 {\n  5 "image/webp"\n  13 1\n  2 <bytes 32>\n}». */
export function describe(buf, { depth = 0, maxDepth = 8, maxLines = 120, full = false } = {}) {
  const lines = [];
  const pad = (d) => '  '.repeat(d);
  // Bytes largos repetidos (la misma huella en dos lugares) llevan la misma letra: se ve qué apunta a qué sin
  // mostrar el valor.
  const seen = new Map();
  const count = new Map();
  const tally = (fields) => {
    for (const f of fields) {
      if (f.type !== 'bytes') continue;
      if (f.value.length >= 16 && asText(f.value) === null) {
        const k = Buffer.from(f.value).toString('hex');
        count.set(k, (count.get(k) || 0) + 1);
      }
      const nested = asMessage(f.value);
      if (nested) tally(nested);
    }
  };
  try {
    tally(parseFields(buf));
  } catch {
    /* se reporta abajo */
  }
  const label = (bytes) => {
    const k = Buffer.from(bytes).toString('hex');
    if ((count.get(k) || 0) < 2) return '';
    if (!seen.has(k)) seen.set(k, String.fromCharCode(65 + seen.size));
    return ` #${seen.get(k)}`;
  };
  const walk = (fields, d) => {
    for (const f of fields) {
      if (lines.length >= maxLines) return;
      if (f.type === 'varint') lines.push(`${pad(d)}${f.n} ${f.value}`);
      else if (f.type !== 'bytes') lines.push(`${pad(d)}${f.n} <${f.type}>`);
      else {
        const text = asText(f.value);
        const nested = d < maxDepth ? asMessage(f.value) : null;
        // Un texto legible gana; si no, se intenta como mensaje anidado; si no, son bytes.
        if (text !== null && (!nested || /^[\x20-\x7e]+$/.test(text))) lines.push(`${pad(d)}${f.n} ${full ? JSON.stringify(text) : showText(text)}`);
        else if (nested) {
          lines.push(`${pad(d)}${f.n} {`);
          walk(nested, d + 1);
          lines.push(`${pad(d)}}`);
        } else lines.push(`${pad(d)}${f.n} <bytes ${f.value.length}${label(f.value)}>${full ? ` ${Buffer.from(f.value).toString('hex')}` : ''}`);
      }
    }
  };
  walk(parseFields(buf), depth);
  if (lines.length >= maxLines) lines.push('…');
  return lines.join('\n');
}

/** Vuelve a escribir campos leídos con parseFields (en el mismo orden). */
export function serializeFields(fields) {
  const varint = (n) => {
    const out = [];
    let v = BigInt(n);
    do {
      let b = Number(v & 0x7fn);
      v >>= 7n;
      if (v) b |= 0x80;
      out.push(b);
    } while (v);
    return Buffer.from(out);
  };
  const wire = { varint: 0, fixed64: 1, bytes: 2, fixed32: 5 };
  return Buffer.concat(
    fields.map((f) => {
      const tag = varint((BigInt(f.n) << 3n) | BigInt(wire[f.type]));
      if (f.type === 'varint') return Buffer.concat([tag, varint(f.value)]);
      if (f.type === 'bytes') return Buffer.concat([tag, varint(f.value.length), Buffer.from(f.value)]);
      return Buffer.concat([tag, Buffer.from(f.value)]);
    })
  );
}
