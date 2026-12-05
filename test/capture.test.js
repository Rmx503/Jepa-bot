/** Captura (.captura) y lectura de protobuf sin esquema. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { proto } from '@whiskeysockets/baileys';
import { describe, parseFields } from '../src/lib/protowire.js';
import { Capture, installCapture } from '../src/lib/capture.js';

const sticker = () =>
  proto.Message.encode({
    stickerMessage: {
      url: 'https://mmg.whatsapp.net/v/t62/abc?ccb=1',
      fileSha256: Buffer.alloc(32, 7),
      mediaKey: Buffer.alloc(32, 9),
      mimetype: 'image/webp',
      directPath: '/v/t62.15575-24/123456789_abcdefghijk.enc',
      isAnimated: true
    }
  }).finish();

test('describe un sticker sin mostrar claves ni direcciones', () => {
  const tree = describe(Buffer.from(sticker()));
  assert.match(tree, /^26 \{/);
  assert.match(tree, /5 "image\/webp"/);
  assert.match(tree, /13 1/);
  assert.match(tree, /1 <url>/);
  assert.match(tree, /8 <ruta t62\.15575-24>/, 'de la ruta solo el tipo de archivo');
  assert.match(tree, /4 <bytes 32>/);
  assert.ok(!tree.includes('mmg.whatsapp.net') && !tree.includes('abcdefghijk'));
});

test('campos desconocidos (los de un formato nuevo) también se ven', () => {
  // Un campo 99 que Baileys no conoce, dentro del sticker: protobufjs lo tiraría, protowire lo muestra.
  const extra = Buffer.from([0x9a, 0x06, 0x03, 0x08, 0x2a, 0x10]); // 99: bytes(3) → {1: 42, …}
  const raw = Buffer.concat([Buffer.from(sticker()), Buffer.from([0xd2, 0x01, extra.length]), extra]);
  assert.ok(parseFields(raw).some((f) => f.n === 26));
  assert.match(describe(raw), /26 \{/);
});

test('la captura solo guarda stickers, solo mientras está encendida, y no rompe la lectura', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sabot-cap-'));
  const cap = new Capture({ dir });
  const seen = [];
  cap.onItem = (it) => seen.push(it);
  installCapture(proto, cap);
  const text = proto.Message.encode({ conversation: 'hola secreto' }).finish();

  proto.Message.decode(sticker()); // apagada: nada
  assert.equal(seen.length, 0);

  cap.start('chat@s.whatsapp.net');
  assert.equal(proto.Message.decode(text).conversation, 'hola secreto');
  assert.equal(seen.length, 0, 'un texto nunca se captura');
  const msg = proto.Message.decode(sticker());
  assert.equal(msg.stickerMessage.mimetype, 'image/webp', 'el mensaje se lee igual que siempre');
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].kinds, ['stickerMessage']);
  await new Promise((r) => setTimeout(r, 50));
  const files = await readdir(dir);
  assert.equal(files.filter((f) => f.endsWith('.bin')).length, 1);
  assert.equal(cap.take().length, 1);
  cap.stop();
  proto.Message.decode(sticker());
  assert.equal(seen.length, 1, 'apagada otra vez: nada');
  await rm(dir, { recursive: true, force: true });
});

test('un campo que Baileys no conoce se captura aunque no haya sticker', async () => {
  const cap = new Capture({});
  const seen = [];
  cap.onItem = (it) => seen.push(it);
  installCapture(proto, cap);
  cap.start('c');
  // Campo 250 (desconocido) con un mensaje dentro: Baileys lo tira al leer.
  const inner = Buffer.from([0x0a, 0x03, 0x61, 0x62, 0x63]); // 1: "abc"
  const raw = Buffer.concat([Buffer.from([0xd2, 0x0f, inner.length]), inner]);
  proto.Message.decode(raw);
  assert.equal(seen.length, 1);
  assert.match(seen[0].kinds.join(), /campos nuevos/);
  assert.match(seen[0].tree, /250 \{/);
  cap.stop();
});

test('con full se ven todos los valores', () => {
  const tree = describe(Buffer.from(sticker()), { full: true });
  assert.match(tree, /1 "https:\/\/mmg\.whatsapp\.net\/v\/t62\/abc\?ccb=1"/);
  assert.match(tree, /4 <bytes 32> 0909/);
});

test('firma de streaming: un tramo de 10 bytes por cada 64 KiB', async () => {
  const { streamingSidecar } = await import('../src/lib/sidecar.js');
  const keys = { iv: Buffer.alloc(16, 1), macKey: Buffer.alloc(32, 2) };
  assert.equal(streamingSidecar(Buffer.alloc(13230, 3), keys).length, 10);
  assert.equal(streamingSidecar(Buffer.alloc(200_000, 3), keys).length, 40);
  assert.notDeepEqual(streamingSidecar(Buffer.alloc(100, 3), keys, 'ivBody'), streamingSidecar(Buffer.alloc(100, 3), keys, 'body'));
});
