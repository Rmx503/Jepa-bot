# 🛰️ API de control remoto (panel AlexRPJ)

Con la API, tu panel web **AlexRPJ** (o cualquier otra app) puede manejar el bot:

- ver el estado y el **QR / código de vinculación**;
- cambiar ajustes en caliente y **pausar o reanudar** el bot;
- listar, escuchar, renombrar y borrar stickers sonoros, o **crearlos desde la app**;
- **enviar** textos, stickers y sonoros a chats, grupos y **a tu canal de WhatsApp**;
- recibir **avisos** (webhooks firmados) y **eventos en vivo** (SSE).

> 🔒 La API **no da acceso a tus conversaciones**: no puede leer mensajes ni contactos, solo manejar las funciones del bot.

---

## 1. Activarla

```bash
npm run token          # genera API_TOKEN y WEBHOOK_SECRET aleatorios
```

En `.env`:

```ini
API_ENABLED=true
API_TOKEN=<pega aquí el token generado>       # mínimo 32 caracteres
API_HOST=127.0.0.1                            # solo este equipo (lo más seguro)
API_PORT=8787
API_CORS_ORIGINS=https://tu-panel-alexrpj.com # solo si el navegador llama directo a la API

# Avisos hacia el backend de AlexRPJ (opcional)
WEBHOOK_URL=https://tu-backend-alexrpj.com/webhooks/sticker-bot
WEBHOOK_SECRET=<pega aquí el secreto generado>
WEBHOOK_EVENTS=                                # vacío = todos; o p. ej. connection,qr,sonoro.created,error
```

Arranca con `npm start` y verás: `🛰️ API de control escuchando en http://127.0.0.1:8787/api`.

### ¿Cómo llega AlexRPJ al bot?

El bot corre en tu PC o servidor y el panel vive en Internet, así que hay que unirlos de forma **segura (HTTPS)**:

| Opción | Cuándo | Cómo |
|---|---|---|
| **Mismo servidor** | AlexRPJ y el bot en la misma máquina | Deja `API_HOST=127.0.0.1` y llama a `http://127.0.0.1:8787` desde el backend de AlexRPJ |
| **Túnel** (sin abrir puertos) | El bot está en casa o detrás de un router | `cloudflared tunnel --url http://127.0.0.1:8787` y usa la URL `https://…` que te da |
| **Proxy inverso** | Tienes un VPS con dominio | Caddy: `bot.tudominio.com { reverse_proxy 127.0.0.1:8787 }` (HTTPS automático) y `API_TRUST_PROXY=true` |

**Nunca expongas el puerto 8787 directamente a Internet sin HTTPS.**

**Dónde guardar el token:** lo ideal es que solo lo conozca el **backend** de AlexRPJ. El navegador habla con tu backend, y tu backend con el bot. Si tu panel es solo frontend (sin backend), el token queda visible para cualquiera que abra el panel. En ese caso, que solo lo uses tú.

---

## 2. Autenticación

Todas las rutas (menos `/api/health`) piden la cabecera:

```
Authorization: Bearer <API_TOKEN>
```

Protecciones integradas:
- **10 tokens incorrectos** desde una IP → esa IP queda bloqueada 10 minutos.
- `API_RATE_PER_MIN` (120) peticiones por minuto y por IP.
- `API_SEND_PER_MIN` (20) envíos por minuto en total, para que WhatsApp no bloquee tu número por spam.
- Cuerpos de hasta `API_MAX_BODY_MB` (25 MB).

---

## 3. Rutas

Los archivos (imágenes, vídeos, audios) se envían en **base64** dentro del JSON (vale también un *data URL*: `data:video/mp4;base64,...`).

`to` acepta un **número con código de país** (`5215512345678`, `+52 1 55…`), un **grupo** (`…@g.us`), un **canal** (`…@newsletter`, o la palabra `canal` para el canal configurado) o un JID (`…@s.whatsapp.net`). Si pones un número, el bot comprueba que tenga WhatsApp. Con `canal`, si el número del bot no es administrador del canal responde `422` explicando cómo hacerlo.

### Estado y vinculación
| Método | Ruta | Descripción |
|---|---|---|
| GET | `/api/health` | `{ ok: true }` (sin token, para monitores de disponibilidad) |
| GET | `/api/status` | `connection` (`connecting`/`open`/`close`/`logged_out`), `linked`, `me`, **`qr`** (mientras no esté vinculado), `pairingCode`, `enabled`, estadísticas, cola, memoria |
| POST | `/api/pairing-code` | `{ phone }` → `{ code: "ABCD-EFGH" }` para vincular sin QR |

**Mostrar el QR en AlexRPJ:** toma `status.qr` (o el evento `qr`) y dibújalo con cualquier librería de QR, por ejemplo `qrcode`: `QRCode.toCanvas(canvas, qr)`.

### Ajustes
| Método | Ruta | Descripción |
|---|---|---|
| GET | `/api/settings` | Ajustes actuales |
| PATCH | `/api/settings` | Cambia uno o varios. Se aplican al momento y se guardan |

Ajustes editables: `enabled` (pausa), `botName`, `packName`, `packAuthor`, `publicMode`, `autoStickerPrivate`, `autoPlayDefault`, `reactions`, `normalizeAudio`, `trimSilence`, `maxStickerSeconds` (1–10), `maxAudioSeconds` (1–600), `pendingTimeoutSec`, `playCooldownSec`, `userCooldownSec`, `prefixes` (lista), `owners` (lista de números), `channel` (enlace `https://whatsapp.com/channel/…`, JID `…@newsletter` o `""` para quitarlo).
Los ajustes de la propia API (token, puerto…) **no** se pueden cambiar desde la API.

### Canal de WhatsApp
| Método | Ruta | Descripción |
|---|---|---|
| GET | `/api/pending` | Stickers sonoros a medias que esperan la otra parte: `chat`, `since`, `waitingFor` (`audio`/`visual`). Sirve para que otro asistente en el mismo número no conteste esa nota de voz |
| GET | `/api/channel` | El canal configurado: `id`, `name`, `role` (`OWNER`/`ADMIN`/`SUBSCRIBER`…), `canPost`, `subscribers` |

Para publicar, usa las rutas de *Enviar* con `"to": "canal"`.

### Chats
| Método | Ruta | Descripción |
|---|---|---|
| POST | `/api/groups/join` | `{ link }` → entra al grupo con su link de invitación: `{ group: { jid, subject } }` |
| GET | `/api/groups` | Grupos donde está el bot: `id`, `subject`, `size`, `autoplay` |
| GET | `/api/chats` | Chats con ajustes propios |
| PATCH | `/api/chats/:jid` | `{ autoplay: true/false }` |

### Stickers sonoros
| Método | Ruta | Descripción |
|---|---|---|
| GET | `/api/sonoros?chat=<jid>` | Lista: `id`, `name`, `seconds`, `plays`, `chat`, `createdAt` |
| POST | `/api/sonoros` | Crea uno: `{ media, audio?, name?, mode?, to?, pack?, author?, link? }` → 201 |
| GET | `/api/sonoros/:id` | Detalle |
| GET | `/api/sonoros/:id/audio` | Audio `audio/ogg` (para reproducirlo en el panel) |
| GET | `/api/sonoros/:id/sticker` | Sticker `image/webp` (para mostrarlo en el panel) |
| PATCH | `/api/sonoros/:id` | `{ name }` |
| DELETE | `/api/sonoros/:id` | Lo borra (el sticker deja de sonar) |

Para `POST /api/sonoros`:
- `media`: imagen, GIF o vídeo. Si es un **vídeo con sonido**, `audio` es opcional.
- `mode`: `contain` (por defecto), `crop` o `circle`.
- `to`: opcional; si lo pones, también lo envía a ese chat.
- `link: true` con un `.webp`: vincula **ese** sticker tal cual, sin recodificarlo.

### Enviar
| Método | Ruta | Cuerpo |
|---|---|---|
| POST | `/api/send/text` | `{ to, text }` |
| POST | `/api/send/sticker` | `{ to, media, mode?, pack?, author? }` |
| POST | `/api/send/sonoro` | `{ to, id, audio? }` (sticker + su nota de voz; `audio: false` = solo el sticker) |

### Errores
JSON `{ error, details? }` con: `400` datos inválidos · `401` token · `404` no existe / sin WhatsApp · `413` demasiado grande · `415` falta `Content-Type: application/json` · `422` archivo no procesable · `429` límite · `503` bot desconectado.

---

## 4. Eventos

| Tipo | Datos |
|---|---|
| `connection` | `connection`, `linked`, `me`, `reason?` |
| `qr` | `qr` (texto para dibujar el código) |
| `pairing.code` | `code` |
| `sonoro.created` | `id`, `name`, `seconds`, `chat`, `source` (`whatsapp`/`api`), `linked` |
| `sonoro.deleted` | `id`, `source` |
| `sonoro.played` | `id`, `chat` |
| `sticker.created` | `chat`, `animated`, `source` |
| `channel.posted` | `channel`, `kind` (`sticker`/`sonoro`), `id?` |
| `group.joined` | `jid`, `subject` |
| `settings.updated` | `keys` |
| `chat.updated` | `jid`, `autoplay` |
| `error` | `message`, `chat` |

Cada evento tiene la forma `{ id, type, at, data }`.

### Avisos (webhooks)
El bot hace `POST` a `WEBHOOK_URL` con el evento en JSON y estas cabeceras:

```
X-StickerBot-Event: sonoro.created
X-StickerBot-Id: 42
X-StickerBot-Timestamp: 1764432000
X-StickerBot-Signature: sha256=<HMAC-SHA256(WEBHOOK_SECRET, "<timestamp>.<cuerpo crudo>")>
```

- **Verifica siempre la firma** y rechaza timestamps de hace más de 5 minutos. Lo tienes resuelto en [`examples/webhook-receiver.js`](../examples/webhook-receiver.js).
- Si tu servidor falla (5xx o sin respuesta), el bot **reintenta 3 veces** (2 s, 10 s, 30 s). Un mismo aviso podría llegar dos veces, así que usa `X-StickerBot-Id` para no procesarlo dos veces.

### Eventos en vivo (SSE)
`GET /api/events` mantiene la conexión abierta y envía cada evento al momento. Al reconectar, envía `Last-Event-ID` para recibir los que te perdiste. El cliente de ejemplo ya lo hace: `bot.onEvents(evt => …)`.

---

## 5. Cliente listo para AlexRPJ

[`examples/alexrpj-client.js`](../examples/alexrpj-client.js) no tiene dependencias y funciona en el navegador o en Node 18+:

```js
import { StickerBotClient } from './alexrpj-client.js';

const bot = new StickerBotClient({ baseUrl: 'https://bot.tudominio.com', token: process.env.STICKER_BOT_TOKEN });

const estado = await bot.status();                // ¿conectado? ¿QR?
await bot.updateSettings({ packName: 'AlexRPJ' }); // cambiar ajustes
await bot.pause();                                 // pausar el bot

// Crear un sonoro desde un <input type="file"> y mandarlo a un grupo
const { sonoro } = await bot.createSonoro({ media: input.files[0], name: 'risa', to: '1203630…@g.us' });

// Reproducir un sonoro en el panel
audio.src = URL.createObjectURL(await bot.sonoroAudio(sonoro.id));

// Avisos en vivo
const stop = bot.onEvents((evt) => console.log(evt.type, evt.data));
```

### Con curl
```bash
curl -H "Authorization: Bearer $API_TOKEN" http://127.0.0.1:8787/api/status
```
```bash
curl -X PATCH -H "Authorization: Bearer $API_TOKEN" -H "Content-Type: application/json" \
  -d '{"enabled": false}' http://127.0.0.1:8787/api/settings
```
```bash
curl -X POST -H "Authorization: Bearer $API_TOKEN" -H "Content-Type: application/json" \
  -d "{\"to\":\"5215512345678\",\"media\":\"$(base64 -w0 video.mp4)\",\"name\":\"risa\"}" \
  http://127.0.0.1:8787/api/sonoros
```
