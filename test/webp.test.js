import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { parseWebp, getWebpInfo, addStickerMetadata, readStickerMetadata, isAnimatedWebp } from '../src/lib/webp.js';

const meta = { packName: 'Mi Pack', publisher: 'Autor ñ', emojis: ['🔊', '😂'] };

async function decodes(buf) {
  const m = await sharp(buf, { animated: true }).metadata();
  await sharp(buf, { animated: true }).raw().toBuffer();
  return m;
}

test('WebP con alfa (VP8X ya presente): EXIF añadido y legible', async () => {
  const src = await sharp({ create: { width: 512, height: 512, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0.5 } } }).webp().toBuffer();
  const out = addStickerMetadata(src, meta);
  const info = getWebpInfo(out);
  assert.equal(info.width, 512);
  assert.equal(info.hasExif, true);
  assert.deepEqual(readStickerMetadata(out).emojis, ['🔊', '😂']);
  assert.equal(readStickerMetadata(out).publisher, 'Autor ñ');
  const m = await decodes(out);
  assert.ok(m.exif, 'libvips ve el EXIF');
});

test('WebP opaco con pérdida (solo VP8): se crea VP8X con las dimensiones correctas', async () => {
  const src = await sharp({ create: { width: 512, height: 300, channels: 3, background: '#00ff00' } }).webp({ quality: 80 }).toBuffer();
  assert.deepEqual(parseWebp(src).map((c) => c.fourcc), ['VP8 ']);
  const out = addStickerMetadata(src, meta);
  const chunks = parseWebp(out).map((c) => c.fourcc);
  assert.deepEqual(chunks, ['VP8X', 'VP8 ', 'EXIF']);
  const info = getWebpInfo(out);
  assert.equal(info.width, 512);
  assert.equal(info.height, 300);
  const m = await decodes(out);
  assert.equal(m.width, 512);
  assert.equal(m.height, 300);
});

test('WebP sin pérdida (VP8L): dimensiones y alfa leídos del bitstream', async () => {
  const src = await sharp({ create: { width: 100, height: 77, channels: 4, background: { r: 0, g: 0, b: 255, alpha: 0.2 } } }).webp({ lossless: true }).toBuffer();
  const before = getWebpInfo(src);
  assert.equal(before.width, 100);
  assert.equal(before.height, 77);
  const out = addStickerMetadata(src, meta);
  assert.equal(getWebpInfo(out).alpha, true);
  await decodes(out);
});

test('Reemplaza el EXIF existente en vez de duplicarlo', async () => {
  const src = await sharp({ create: { width: 64, height: 64, channels: 4, background: '#fff' } }).webp().toBuffer();
  const once = addStickerMetadata(src, { packName: 'A', publisher: 'B' });
  const twice = addStickerMetadata(once, { packName: 'C', publisher: 'D' });
  assert.equal(parseWebp(twice).filter((c) => c.fourcc === 'EXIF').length, 1);
  assert.equal(readStickerMetadata(twice).packName, 'C');
});

test('WebP animado: conserva la animación y añade EXIF', async () => {
  const gif = await sharp({ create: { width: 64, height: 64 * 3, channels: 4, background: '#f0f' } }).gif().toBuffer();
  const anim = await sharp(gif, { animated: true }).webp({ loop: 0 }).toBuffer();
  const framesSrc = await sharp(
    Buffer.concat([0, 1, 2].map((i) => Buffer.alloc(32 * 32 * 4, i * 80))),
    { raw: { width: 32, height: 96, channels: 4, pageHeight: 32 } }
  )
    .webp({ loop: 0, delay: [100, 100, 100] })
    .toBuffer();
  for (const buf of [anim, framesSrc]) {
    const out = addStickerMetadata(buf, meta);
    if (isAnimatedWebp(buf)) {
      assert.equal(isAnimatedWebp(out), true);
      const m = await decodes(out);
      assert.ok(m.pages >= 1);
    }
    assert.equal(readStickerMetadata(out).packName, 'Mi Pack');
  }
});

test('Rechaza archivos que no son WebP', () => {
  assert.throws(() => parseWebp(Buffer.from('hola mundo, esto no es webp')));
  assert.equal(readStickerMetadata(Buffer.from('nada')), null);
});
