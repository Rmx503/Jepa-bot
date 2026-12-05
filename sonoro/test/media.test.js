import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { createSticker, toVoiceNote, stickerToMedia, detectFormat, computeWaveform, LIMITS } from '../src/lib/media.js';
import { getWebpInfo, readStickerMetadata } from '../src/lib/webp.js';
import { UserError } from '../src/lib/errors.js';
import { makeFixtures } from './helpers.js';

let fx;
before(async () => {
  fx = await makeFixtures();
});
after(() => fx?.cleanup());

function assertValidSticker(webp, { animated }) {
  const info = getWebpInfo(webp);
  assert.equal(info.width, 512, 'ancho 512');
  assert.equal(info.height, 512, 'alto 512');
  assert.equal(info.animated, animated);
  assert.equal(info.hasExif, true);
  assert.ok(webp.length <= (animated ? LIMITS.animatedBytes : LIMITS.staticBytes), `tamaño ${webp.length}`);
}

test('detectFormat reconoce los formatos habituales', () => {
  assert.equal(detectFormat(fx.files['photo.jpg']), 'jpeg');
  assert.equal(detectFormat(fx.files['noise.png']), 'png');
  assert.equal(detectFormat(fx.files['clip.mp4']), 'mp4');
  assert.equal(detectFormat(fx.files['anim.gif']), 'gif');
  assert.equal(detectFormat(fx.files['voice.ogg']), 'ogg');
  assert.equal(detectFormat(fx.files['song.mp3']), 'mp3');
});

test('Foto → sticker estático 512×512 ≤ 100 KB con metadatos', async () => {
  const st = await createSticker(fx.files['photo.jpg'], { packName: 'Pack', publisher: 'Yo' });
  assertValidSticker(st.webp, { animated: false });
  assert.deepEqual({ ...readStickerMetadata(st.webp), packId: undefined, emojis: undefined }, { packName: 'Pack', publisher: 'Yo', packId: undefined, emojis: undefined });
});

test('Imagen muy pesada (ruido) igualmente cabe en 100 KB', async () => {
  const st = await createSticker(fx.files['noise.png']);
  assertValidSticker(st.webp, { animated: false });
});

test('Modo círculo: esquinas transparentes y centro opaco', async () => {
  const st = await createSticker(fx.files['photo.jpg'], { mode: 'circle' });
  const { data, info } = await sharp(st.webp).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const alpha = (x, y) => data[(y * info.width + x) * 4 + 3];
  assert.equal(alpha(2, 2), 0);
  assert.equal(alpha(509, 509), 0);
  assert.equal(alpha(256, 256), 255);
});

test('Vídeo largo → sticker animado ≤ 500 KB, recortado a 10 s', async () => {
  const st = await createSticker(fx.files['long_video.mp4']);
  assertValidSticker(st.webp, { animated: true });
  assert.equal(st.cut, true);
  const m = await sharp(st.webp, { animated: true }).metadata();
  const total = m.delay.reduce((a, b) => a + b, 0);
  assert.ok(total <= 10_000, `duración ${total} ms`);
  assert.ok(m.delay.every((d) => d >= 8), 'cada frame ≥ 8 ms');
});

test('GIF animado → sticker animado', async () => {
  const st = await createSticker(fx.files['anim.gif'], { mode: 'crop' });
  assertValidSticker(st.webp, { animated: true });
});

test('Un audio no se puede convertir en sticker (error amigable)', async () => {
  await assert.rejects(createSticker(fx.files['song.mp3']), UserError);
});

test('Audio → nota de voz OGG/Opus con forma de onda', async () => {
  const v = await toVoiceNote(fx.files['voice.ogg']);
  assert.equal(detectFormat(v.ogg), 'ogg');
  assert.ok(v.ogg.includes(Buffer.from('OpusHead')), 'códec Opus');
  assert.ok(v.seconds >= 2 && v.seconds <= 4, `segundos ${v.seconds}`);
  assert.equal(v.waveform.length, 64);
  assert.ok(Math.max(...v.waveform) === 100 && v.waveform.every((x) => x >= 0 && x <= 100));
});

test('Audio largo se recorta al máximo configurado', async () => {
  const v = await toVoiceNote(fx.files['song.mp3'], { maxSeconds: 5 });
  assert.equal(v.cut, true);
  assert.ok(v.seconds <= 5);
});

test('Vídeo sin pista de audio → error amigable', async () => {
  await assert.rejects(toVoiceNote(fx.files['silent.mp4']), UserError);
});

test('Sticker → imagen JPEG / sticker animado → MP4', async () => {
  const s = await createSticker(fx.files['photo.jpg']);
  const img = await stickerToMedia(s.webp);
  assert.equal(img.kind, 'image');
  assert.equal(detectFormat(img.buffer), 'jpeg');
  const a = await createSticker(fx.files['anim.gif']);
  const vid = await stickerToMedia(a.webp);
  assert.equal(vid.kind, 'video');
  assert.equal(detectFormat(vid.buffer), 'mp4');
});

test('computeWaveform normaliza a 0–100', () => {
  const pcm = Buffer.alloc(8000 * 2);
  for (let i = 0; i < 8000; i++) pcm.writeInt16LE(Math.round(Math.sin(i / 10) * 10000 * (i / 8000)), i * 2);
  const w = computeWaveform(pcm);
  assert.equal(w.length, 64);
  assert.equal(Math.max(...w), 100);
  assert.ok(w[0] < w[63]);
  assert.deepEqual(Array.from(computeWaveform(Buffer.alloc(0))), new Array(64).fill(0));
});

test('sticker con sonido: siempre fluido (12-15 cuadros/s); con poco peso se acorta, con más peso queda entero', async () => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { runFfmpeg } = await import('../src/lib/ffmpeg.js');
  const { createSticker, LIMITS } = await import('../src/lib/media.js');
  const { getWebpInfo } = await import('../src/lib/webp.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'sabot-long-'));
  const fps = async (webp) => {
    const meta = await sharp(webp, { animated: true }).metadata();
    const d = (meta.delay || []).slice(1, -1);
    return 1000 / (d.reduce((a, b) => a + b, 0) / d.length);
  };
  try {
    const file = path.join(dir, 'largo.mp4');
    await runFfmpeg(['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=480x360:r=25:d=40', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]);
    const buf = await readFile(file);
    const normal = await createSticker(buf, {});
    assert.equal(normal.cut, true, 'sin modo largo se corta a 10 s');

    const light = await createSticker(buf, { long: true, maxSeconds: 60, maxBytes: 1024 * 1024 });
    assert.ok(light.webp.length <= 1024 * 1024, `pesa ${light.webp.length}`);
    assert.equal(getWebpInfo(light.webp).width, LIMITS.size);
    assert.ok((await fps(light.webp)) >= 11, 'fluido (12-15 cuadros/s)');

    const heavy = await createSticker(buf, { long: true, maxSeconds: 60, maxBytes: 6 * 1024 * 1024 });
    assert.equal(heavy.cut, false, 'con más peso queda entero');
    assert.ok(heavy.seconds >= 39);
    assert.ok((await fps(heavy.webp)) >= 14, 'fluido');
    assert.ok(heavy.seconds >= light.seconds);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('un video horizontal llena todo el cuadro por defecto; «completo» lo deja entero con bordes', async () => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { runFfmpeg } = await import('../src/lib/ffmpeg.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'sabot-fill-'));
  try {
    const file = path.join(dir, 'ancho.mp4');
    await runFfmpeg(['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=15:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]);
    const buf = await readFile(file);
    const alphaTop = async (webp) => {
      const { data, info } = await sharp(webp, { pages: 1 }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      return data[(8 * info.width + 256) * 4 + 3]; // un punto arriba al centro
    };
    assert.equal(await alphaTop((await createSticker(buf, {})).webp), 255, 'lleno: sin franja transparente arriba');
    assert.equal(await alphaTop((await createSticker(buf, { mode: 'contain' })).webp), 0, 'completo: franja transparente');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('el sticker nunca se encoge: aunque haya que comprimir mucho, el video llena el cuadro', async () => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { runFfmpeg } = await import('../src/lib/ffmpeg.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'sabot-big-'));
  const box = async (webp) => {
    const { data, info } = await sharp(webp, { pages: 1 }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    let min = 999;
    let max = 0;
    for (let x = 0; x < info.width; x++) if (data[(256 * info.width + x) * 4 + 3] > 10) ((min = Math.min(min, x)), (max = Math.max(max, x)));
    return max - min + 1;
  };
  try {
    const file = path.join(dir, 'ruido.mp4');
    await runFfmpeg(['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'nullsrc=s=720x1280:r=30:d=12,geq=random(1)*255:random(1)*255:random(1)*255', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', file]);
    const buf = await readFile(file);
    const normal = await createSticker(buf, {});
    assert.equal(await box(normal.webp), 512, 'sticker normal, muy comprimido, sigue llenando el cuadro');
    const sound = await createSticker(buf, { long: true, maxSeconds: 60, maxBytes: 1024 * 1024 });
    assert.equal(await box(sound.webp), 512, 'sticker con sonido también');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
