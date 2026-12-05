/**
 * Avisos (webhooks) hacia tu panel AlexRPJ.
 *
 * Cada evento se envía como POST JSON firmado con HMAC-SHA256:
 *   X-StickerBot-Event:     tipo de evento (p. ej. sonoro.created)
 *   X-StickerBot-Timestamp: segundos Unix
 *   X-StickerBot-Signature: sha256=<hex de HMAC(WEBHOOK_SECRET, "<timestamp>.<cuerpo>")>
 * El receptor debe verificar la firma (ver verifyWebhookSignature) y rechazar timestamps viejos.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const signWebhook = (secret, timestamp, body) => createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');

/** Verificación para el lado receptor (copiable en el backend de AlexRPJ). */
export function verifyWebhookSignature({ secret, body, timestamp, signature, toleranceSec = 300, now = Date.now() }) {
  if (!secret || !body || !timestamp || !signature) return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > toleranceSec) return false;
  const expected = Buffer.from(`sha256=${signWebhook(secret, timestamp, body)}`);
  const given = Buffer.from(String(signature));
  return expected.length === given.length && timingSafeEqual(expected, given);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function startWebhooks({ events, url, secret, filter = [], logger, fetchImpl = globalThis.fetch, retryDelays = [2000, 10_000, 30_000] }) {
  const queue = [];
  let busy = false;
  let stopped = false;

  async function deliver(evt) {
    const body = JSON.stringify(evt);
    for (let attempt = 0; attempt <= retryDelays.length && !stopped; attempt++) {
      const ts = String(Math.floor(Date.now() / 1000));
      try {
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'user-agent': 'sticker-sonoro-bot-webhook',
            'x-stickerbot-event': evt.type,
            'x-stickerbot-id': String(evt.id),
            'x-stickerbot-timestamp': ts,
            'x-stickerbot-signature': `sha256=${signWebhook(secret, ts, body)}`
          },
          body,
          signal: AbortSignal.timeout(8000)
        });
        if (res.ok) return true;
        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
          logger.warn(`Webhook rechazado (${res.status}) para ${evt.type}; no se reintenta.`);
          return false;
        }
        logger.warn(`Webhook respondió ${res.status} para ${evt.type} (intento ${attempt + 1}).`);
      } catch (err) {
        logger.warn(`Webhook sin respuesta para ${evt.type} (intento ${attempt + 1}): ${err?.message || err}`);
      }
      if (attempt < retryDelays.length) await sleep(retryDelays[attempt]);
    }
    return false;
  }

  async function drain() {
    if (busy) return;
    busy = true;
    while (queue.length && !stopped) await deliver(queue.shift());
    busy = false;
  }

  const onEvent = (evt) => {
    if (filter.length && !filter.includes(evt.type)) return;
    if (queue.length >= 500) queue.shift(); // no acumulamos sin límite si el panel está caído
    queue.push(evt);
    drain();
  };
  events.on('event', onEvent);

  return {
    pending: () => queue.length + (busy ? 1 : 0),
    stop() {
      stopped = true;
      events.off('event', onEvent);
    }
  };
}
