/**
 * «streamingSidecar» de un archivo de WhatsApp: firmas cortas por tramos del archivo cifrado, para que el teléfono
 * pueda revisar y reproducir el audio por partes. Los stickers con sonido reales la traen en el audio (campo 18);
 * Baileys no la calcula.
 *
 * Cada tramo cubre 64 KiB del archivo cifrado (con el IV delante) más 16 bytes del siguiente (los que hacen falta
 * para descifrar en CBC), y su firma son los primeros 10 bytes de HMAC-SHA256 con la llave de firma del archivo.
 * capturas.js --audio compara estas variantes con la de un sticker real para confirmar cuál usa WhatsApp.
 */
import { createHmac } from 'node:crypto';

export const SIDECAR_CHUNK = 64 * 1024;

/** Variantes: con o sin el IV delante, con o sin los 10 bytes de firma del final del archivo. */
export const SIDECAR_VARIANTS = {
  ivBody: { iv: true, mac: false },
  ivBodyMac: { iv: true, mac: true },
  body: { iv: false, mac: false },
  bodyMac: { iv: false, mac: true }
};

/**
 * enc: el archivo cifrado tal cual se sube (cuerpo + 10 bytes de firma al final).
 * keys: { iv, macKey } del archivo (getMediaKeys de Baileys).
 */
export function streamingSidecar(enc, { iv, macKey }, variant = 'ivBody') { // ivBody: la de la receta fija (RECIPE)
  const v = SIDECAR_VARIANTS[variant];
  if (!v) throw new Error(`variante desconocida: ${variant}`);
  const file = Buffer.from(enc);
  const body = v.mac ? file : file.subarray(0, Math.max(0, file.length - 10));
  const data = v.iv ? Buffer.concat([Buffer.from(iv), body]) : body;
  const parts = [];
  for (let start = 0; start < data.length; start += SIDECAR_CHUNK) {
    const chunk = data.subarray(start, start + SIDECAR_CHUNK + 16);
    parts.push(createHmac('sha256', macKey).update(chunk).digest().subarray(0, 10));
  }
  return Buffer.concat(parts);
}
