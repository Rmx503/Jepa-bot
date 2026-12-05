/**
 * Ejemplo de receptor de avisos (webhooks) para el backend de AlexRPJ. Node 18+, sin dependencias.
 *
 *   WEBHOOK_SECRET=<el mismo del bot> node examples/webhook-receiver.js
 *
 * En el .env del bot:  WEBHOOK_URL=https://tu-backend.com/webhooks/sticker-bot
 *
 * La lógica importante es verifySignature(): cópiala a tu framework (Express, Next.js, etc.).
 * Usa SIEMPRE el cuerpo crudo (sin re-serializar el JSON) para verificar la firma.
 */
import http from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';

const SECRET = process.env.WEBHOOK_SECRET;
const PORT = Number(process.env.PORT || 3001);
if (!SECRET) throw new Error('Define WEBHOOK_SECRET');

function verifySignature(rawBody, headers) {
  const timestamp = headers['x-stickerbot-timestamp'];
  const signature = String(headers['x-stickerbot-signature'] || '');
  if (!timestamp || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false; // anti-repetición: 5 min
  const expected = Buffer.from(`sha256=${createHmac('sha256', SECRET).update(`${timestamp}.${rawBody}`).digest('hex')}`);
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

const seen = new Set(); // ids ya procesados (un aviso reintentado puede llegar dos veces)

http
  .createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/webhooks/sticker-bot') return res.writeHead(404).end();
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 1_000_000) req.destroy();
    });
    req.on('end', () => {
      if (!verifySignature(raw, req.headers)) return res.writeHead(401).end('firma inválida');
      const evt = JSON.parse(raw);
      res.writeHead(200).end('ok'); // responde rápido; procesa después
      if (seen.has(evt.id)) return;
      seen.add(evt.id);

      switch (evt.type) {
        case 'connection':
          console.log(`Bot ${evt.data.connection}${evt.data.reason ? ` (${evt.data.reason})` : ''}`);
          break;
        case 'qr':
          console.log('Nuevo QR para vincular (muéstralo en el panel):', evt.data.qr.slice(0, 20) + '…');
          break;
        case 'sonoro.created':
          console.log(`Nuevo sticker sonoro "${evt.data.name || 'sin nombre'}" (${evt.data.seconds}s) desde ${evt.data.source}`);
          break;
        case 'error':
          console.log('Error en el bot:', evt.data.message);
          break;
        default:
          console.log('Evento', evt.type, evt.data);
      }
    });
  })
  .listen(PORT, () => console.log(`Esperando avisos en http://localhost:${PORT}/webhooks/sticker-bot`));
