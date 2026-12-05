---
name: stickers-con-sonido
description: "Stickers con sonido de WhatsApp (formato nuevo de nov 2026, ícono de bocina) en este bot: cómo se arman por dentro, la receta fija que funciona, cómo investigar un formato nuevo con .captura/.prueba, grupos por link, canal y despliegue. Úsalo para cualquier cambio en los stickers con sonido o si WhatsApp cambia el formato."
---
# Stickers con sonido de WhatsApp

Bot de Node 20+ con Baileys 7 y ffmpeg. En un VPS vive en `/opt/sticker-bot` como servicio `sticker-bot` (usuario `stickerbot`, datos en `/var/lib/sticker-bot`), con una API solo local en `http://127.0.0.1:8787`.

## Estado

**Funciona** (probado en iPhone, nov 2026): `.sa` manda un solo sticker con la bocina, suena al tocarlo y se guarda en favoritos con su audio (ícono de onda). Si sale nativo, el bot contesta «¡Sticker **con sonido** listo!». Si contesta «¡Sticker **sonoro** listo!» y llega una nota de voz aparte, el bot no está actualizado o el envío nativo falló (el registro dice «No pude mandar el sticker con sonido nativo»).

## Comandos

| Comando | Quién | Qué hace |
|---|---|---|
| `.sa [nombre]` | todos* | Video con sonido → sticker con sonido. Foto/GIF/sticker → pide el audio; audio → pide la imagen |
| `.sa todo [nombre]` | todos* | El video entero en 1 MB bajando calidad, detalle y al final cuadros/s (`wholeAttempts`) |
| `.sa corto [nombre]` | todos* | 10 s con más calidad (por defecto `.sa` acepta el video que sea y lo deja de hasta 60 s) |
| `.s [crop/circulo] [Pack\|Autor]` | todos* | Foto/GIF/video → sticker 512×512 |
| `.sonidos [n]` | todos* | Lista los sonoros; `.sonidos 3` manda el 3 |
| `.take`, `.toimg`, `.nota`, `.quitarsonido`, `.autoaudio`, `.cancelar`, `.menu`, `.estado`, `.ping` | todos* | Lo de siempre |
| link de grupo por privado · `.unirse <link>` | dueño | Entra solo al grupo y saluda |
| `.canal …` | dueño | Publica en su canal (sticker + nota de voz) |
| `.captura`, `.prueba`, `.repetir [audio/sticker]` | dueño | Investigar el formato |

\* En grupos, cualquiera (`PUBLIC_GROUPS=true`); por privado, según `PUBLIC_MODE`.

## El formato (visto con .captura)

```
Message
 ├─ 35  messageContextInfo { messageSecret (32 bytes al azar) }
 └─ 134 (nuevo, como FutureProofMessage) { 1: Message
        └─ 26 stickerMessage { url, sha, claves, image/webp, 512x512, isAnimated, stickerSentTs…
               └─ 26 (nuevo) audioMessage {
                      1 url · 2 "audio/ogg; codecs=opus" · 3 fileSha256 · 4 fileLength · 5 seconds
                      7 mediaKey · 8 fileEncSha256 · 9 directPath · 10 mediaKeyTimestamp
                      17 contextInfo { 74 (nuevo) { 1: 1, 2: la MISMA mediaKey del audio } }
                      18 streamingSidecar (10 bytes por cada 64 KiB) } } }
```

Sin `ptt` ni forma de onda en el audio. El sticker no va también suelto fuera del 134.

## La receta fija

`RECIPE` en `src/lib/soundsticker.js`. **No la cambies sin volver a probar con `.prueba` en un teléfono.**

1. Subir el sticker con `prepareWAMessageMedia({ sticker, isAnimated, width: 512, height: 512, mimetype: 'image/webp' })` y `stickerSentTs = Date.now()`.
2. Subir el audio OGG/Opus como **`audio`** (ruta `t62.7114-24`), con `seconds`, guardando el archivo cifrado (envolver `upload`).
3. `streamingSidecar` con la receta **`ivBody`** (`src/lib/sidecar.js`): HMAC-SHA256(macKey del audio) por tramos de 64 KiB + 16 de solape sobre `IV + archivo cifrado sin sus 10 bytes finales`, primeros 10 bytes. (Uno real usa `ivBodyMac`; los dos suenan, la probada es `ivBody`.)
4. Audio = `AudioMessage.encode(sin ptt/waveform/contextInfo)` + campo crudo 17 → 74 `{1:1, 2: mediaKey del audio}`.
5. Sticker = `StickerMessage.encode(sticker)` + campo crudo 26 con el audio.
6. Mensaje = `{ messageContextInfo: { messageSecret } }` + campo crudo 134 = `{1: {26: sticker}}`.

Trucos:
- `installRawEncode(proto)` parchea `proto.Message.encode` para escribir al final los campos de `message[Symbol.for('sticker-sonoro-bot.rawFields')]` (`writer.uint32((n << 3) | 2).bytes(bytes)`); funciona también dentro de `deviceSentMessage`.
- Baileys decide `type="media"`/`mediatype="sticker"` mirando `message.stickerMessage`: se le deja ver con `Object.create({ stickerMessage })` (protobufjs solo escribe propiedades propias).
- Se manda con `sock.relayMessage(jid, mensaje, { messageId })` y se guarda en `sentCache` para reintentos.
- Si falla, sale el clásico (sticker + nota de voz). En canales siempre el clásico.

## Duración, fluidez y peso

- `.sa` acepta el video que sea (descarga hasta `MAX_DOWNLOAD_MB`=300) y dura hasta `SA_MAX_SECONDS` (60 s).
- **Tope para reenviar: sticker + audio ≤ 1 000 000 bytes** (`SOUND_STICKER_TOTAL_BYTES` en bot.js, con 16 KB de margen). Probado en iPhone: ~940 KB sí; 1006 KB de sticker + audio → «can't be forwarded because they're too large»; 3 MB → «no longer available». El audio de los stickers con sonido va a 32 kbps (64 kbps pesaba 240 KB en 30 s). El aviso del bot dice «(30s · 950 KB con audio)».
- **Fluido:** se ve trabado cuando bajan los cuadros por segundo. `.sa` mantiene 12-15 cuadros/s: baja calidad y detalle (encoger y volver a agrandar a 512, filtro de ruido hqdn3d) y, si no alcanza, acorta. Cada look se mide con 6 s de muestra.
- **`.sa todo`:** el video entero; tras los looks fluidos sigue bajando detalle, calidad y cuadros/s (hasta 4) y elige el primero que quepa entero.
- Medido (1 MB): video pesado de 32 s → `.sa` 25 s a 12 c/s, `.sa todo` 32 s a 10 c/s; video de 60 s → `.sa` 38 s, `.sa todo` 60 s a 8 c/s. ~40 s de proceso.
- **Nunca se encoge:** el video siempre ocupa los 512×512 (antes se achicaba y se veía chiquito con la bocina afuera).
- `.s` (sin sonido) sigue en 10 s / 500 KB. HandBrake no sirve: comprime con códecs de video y WhatsApp solo acepta WebP.

## Si WhatsApp cambia el formato

1. `.captura` y reenviarle un sticker con sonido hecho en WhatsApp: describe el protobuf campo por campo, incluidos los que Baileys no conoce (al volver a codificar faltan bytes). Guarda el `.bin` en `data/capturas/`.
2. `node src/tools/capturas.js 1` (letras `#A`, `#B` = bytes repetidos), `--todo` con todos los valores, `--audio` prueba las llaves del audio y las recetas de firma.
3. `.repetir` reenvía el real tal cual; `.repetir audio` = sticker real + nuestro audio; `.repetir sticker` = nuestro sticker + audio real.
4. `.prueba` (respondiendo a un sticker sonoro del bot) hace las 3 variantes y revisa la firma.

Señales: si llega con bocina pero **no suena** y en favoritos sale **sin la onda**, el problema es el audio (llaves, campo 74, firma), no el envío. Usa un sticker nuevo en cada prueba (el teléfono cachea). Confirma siempre la versión del bot antes de probar (`git log --oneline -1`).

## Grupos y canal

- Link `https://chat.whatsapp.com/…` del dueño por privado (o `.unirse`) → `groupGetInviteInfo` + `groupAcceptInvite`, saludo (`GROUP_GREETING`). Errores: 404/406/410 link caducado, 409 ya está, 401/403 no lo dejan. API `POST /api/groups/join`.
- Canal: el número del bot debe ser administrador. `.canal <enlace>` lo guarda; `.canal` respondiendo a algo lo publica.

## Número compartido con otro asistente

Con `SHARED_NUMBER=true` el bot ignora lo que manda la misma cuenta desde otros dispositivos; con `PUBLIC_MODE=false` y `AUTO_STICKER_PRIVATE=false` solo contesta a sus comandos. `GET /api/pending` dice si espera la nota de voz de un `.sa`, para que el otro asistente no la conteste.

## Despliegue

- Instalar: `sudo git clone https://github.com/AlekingXP/sticker-sonoro-bot /opt/sticker-bot && sudo bash /opt/sticker-bot/deploy/instalar-vps.sh`
- Actualizar: `cd /opt/sticker-bot && sudo git pull && sudo systemctl restart sticker-bot && git log --oneline -1`
- Vincular: `sudo journalctl -u sticker-bot -f` → código de 8 letras → Dispositivos vinculados › Vincular con número de teléfono.

## Reglas

- Tokens y códigos de vinculación nunca en chats ni en el repo.
- No cambiar `RECIPE` sin `.prueba` en un teléfono real.
