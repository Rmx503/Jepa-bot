# 🔊 Sticker Sonoro Bot

Bot de WhatsApp para crear **stickers estáticos, animados y _sonoros_** que cumplen al 100 % las especificaciones de WhatsApp (Android, iPhone y Web).

> **Sticker con sonido** = un solo sticker con su audio adentro, el formato nuevo de WhatsApp (noviembre 2026): sale con el ícono de la bocina 🔈 y suena al tocarlo, en cualquier chat. **El bot los crea aunque tu iPhone todavía no tenga la opción.**

---

## 🔊 Cómo funcionan los stickers con sonido

WhatsApp empezó a sacar stickers con sonido propios: se crean desde un video en *Crear sticker › Agregar sonido* y suenan al tocar la bocina. Llegan poco a poco (en Android con la beta 2.26.41.3 o posterior; en iPhone solo a algunas cuentas), así que mucha gente todavía no puede crearlos. **Este bot sí puede**, desde cualquier teléfono:

1. Le mandas un video con `.sa nombre` (o una foto y luego el audio).
2. El bot hace el sticker y el audio y los manda **juntos en un solo mensaje**, igual que uno hecho en WhatsApp: con la bocina, y se guarda en ⭐ favoritos con su sonido.

**Cómo lo logramos.** Baileys, la librería del bot, todavía no conoce ese formato (su última versión es de julio de 2026). Con `.captura` miramos cómo viene uno real por dentro y lo armamos igual (`src/lib/soundsticker.js`):

```
Message
 ├─ 35  messageContextInfo { messageSecret }
 └─ 134 (nuevo) { 1: Message
        └─ 26 stickerMessage { …el sticker de siempre…
               └─ 26 (nuevo) audioMessage { audio/ogg; codecs=opus · sus propias claves · 18 streamingSidecar
                      └─ 17 contextInfo { 74 (nuevo) { 1: 1, 2: la clave (mediaKey) del mismo audio } } } } }
```

- El audio se cifra y se sube como audio normal (llaves de audio, ruta `t62.7114`), sin `ptt` ni forma de onda.
- La firma de streaming (`streamingSidecar`) es HMAC-SHA256 con la llave de firma del audio, por tramos de 64 KiB de IV + archivo cifrado (sin sus 10 bytes de firma final), primeros 10 bytes (`src/lib/sidecar.js`, receta `ivBody`).
- **La receta es fija** (`RECIPE` en `src/lib/soundsticker.js`): es la que sonó y se guardó en favoritos con su audio en un iPhone. No tiene ajustes en `.env`; si se cambia, hay que volver a probarla con `.prueba`.
- Como protobufjs no escribe campos que no conoce, los campos nuevos se escriben como bytes ya armados.

**Si el envío falla** (por ejemplo, si WhatsApp cambia el formato), el bot manda en automático el modo clásico: el sticker y su nota de voz. Ese modo funciona en cualquier versión. En el modo clásico, el bot reconoce la huella del sticker cuando alguien lo reenvía en un chat donde está el bot y contesta con su nota de voz.

**En canales** se publica sticker + nota de voz: en los canales los archivos no van cifrados y el formato nuevo no está probado ahí.

---

## ✨ Qué mejora respecto a los bots típicos de GitHub

| Problema habitual | Qué hace este bot |
|---|---|
| Stickers que salen en blanco en iPhone o "no se pueden enviar" por pesar demasiado | Lienzo **exacto de 512×512**, estáticos **≤ 100 KB**, animados **≤ 500 KB y ≤ 10 s**, con compresión por pasos hasta que cabe |
| Vídeos largos que fallan sin explicación | Se recortan a 10 s y se avisa ✂️ |
| Stickers deformados o mal recortados | Modo normal (sin deformar, fondo transparente), **recorte inteligente** que enfoca lo importante y modo **círculo** con bordes suavizados |
| Notas de voz que no se reproducen en iOS o sin forma de onda | OGG/Opus 48 kHz, `ptt`, duración y **forma de onda de 64 barras** calculadas por el bot |
| Volumen dispar y silencio al inicio en los audios | **Normalización de volumen** (loudnorm) y **recorte de silencio inicial** |
| Dependencia de librerías abandonadas para el EXIF | Escritor **propio** del contenedor RIFF/WebP con metadatos de paquete/autor/emojis (sin dependencias nativas) |
| Se cae al reconectar o se queda colgado | Reconexión con espera exponencial, manejo de sesión cerrada/reemplazada, caché de reintentos (`getMessage`) |
| Un vídeo pesado congela el bot | **Cola de trabajos** con límite de conversiones simultáneas + anti-spam por usuario y por chat |
| No funciona con los nuevos IDs de WhatsApp (LID) | Construido sobre **Baileys 7**: dueños y admins se reconocen por número aunque el mensaje llegue con LID |
| Permisos inexistentes | Solo el creador, un admin del grupo o el dueño pueden quitar un sonido o cambiar la reproducción automática |
| Dependencias de procedencia dudosa (forks de Baileys con malware) | Solo paquetes oficiales y auditados, versiones fijas, scripts de instalación bloqueados y comprobación anti-forks (ver *Seguridad*) |
| Sin forma de manejarlo desde fuera | **API de control remoto** con token, avisos firmados y eventos en vivo, para manejarlo desde tu panel (AlexRPJ) |
| Sin pruebas | **81 pruebas automáticas** (conversión real con ffmpeg, flujos completos con un WhatsApp simulado y la API) y un `npm run check` de diagnóstico |

---

## 🧾 Comandos

Prefijos por defecto: `.` `!` `/` `#` (configurable).

### 🖼️ Stickers
| Comando | Qué hace |
|---|---|
| `.s` | En el pie de una foto/GIF/vídeo, o respondiendo a uno → sticker |
| `.s completo` · `.s circulo` | Los videos y GIF **llenan todo el cuadro, centrados**, para que el sticker se vea grande en el chat; `completo` deja el video entero con bordes transparentes · sticker redondo |
| `.s Mi pack\|Mi nombre` | Paquete y autor personalizados |
| `.take Pack\|Autor` | Responde a un sticker para cambiarle paquete/autor (si era sonoro, **conserva el sonido**) |
| `.toimg` | Sticker → imagen, o → vídeo si es animado |

### 🔊 Stickers sonoros
| Comando | Qué hace |
|---|---|
| `.sa` | Respondiendo a un **vídeo con sonido** → **sticker con sonido** (un solo mensaje con bocina) en un paso |
| `.sa` | Respondiendo a una **foto, GIF o sticker** → el bot te pide el audio (nota de voz, canción o vídeo) |
| `.sa` | Respondiendo a un **audio** → el bot te pide la imagen |
| `.sa nombre` · `.sa circulo` | Ponle nombre · hazlo redondo |
| `.sa` (duración) | El video puede durar **lo que sea**. El sticker con sonido sale **siempre fluido** (15 cuadros/s) y dura hasta 1 minuto (`SA_MAX_SECONDS`). Sticker **y su audio** pesan juntos como máximo **1 000 000 bytes** (~977 KB): con más llega y suena, pero el iPhone **no deja reenviarlo** («too large»; probado: 940 KB sí, 1006 KB no). El audio va a 32 kbps para dejarle más espacio a la imagen. Si no cabe, baja el detalle y, si hace falta, se acorta en vez de verse a saltos (o usa `.sa todo`); nunca se queda en error |
| `.sa 20` · `.sa todo 30` | Un número pone la duración máxima en segundos. El bot dice cuánto dura y pesa cada sticker con su audio («(30s · 950 KB con audio)») |
| `.sa todo` | El video **entero** en el sticker: baja la calidad lo justo (detalle y, si hace falta, cuadros por segundo) para que quepa en 1 MB. Un video pesado de 32 s queda entero a ~10 cuadros/s; uno de 60 s, a ~8 |
| `.sonidos` | Lista los sonoros del chat. `.sonidos 3` reenvía el n.º 3 para guardarlo en favoritos |
| `.quitarsonido` | Responde a un sticker para quitarle el audio |
| `.autoaudio on/off` | Activa o desactiva que suenen solos en este chat (en grupos solo admins) |
| `.cancelar` | Cancela un sticker sonoro a medias |

> Truco: si haces `.sa` sobre un sticker **que ya existe**, el bot lo vincula **tal cual**. El sticker que ya tienes en favoritos pasa a sonar sin tener que guardar uno nuevo.

### 👥 Grupos (solo el dueño)
| Comando | Qué hace |
|---|---|
| *(link solo)* | Mándale al bot por privado el link de un grupo (`https://chat.whatsapp.com/…`) y entra solo, saluda y explica cómo usarlo |
| `.unirse <link>` | Lo mismo con comando (también respondiendo a un mensaje que tenga el link) |

En los grupos **cualquiera** puede usar los comandos (`.s`, `.sa`, `.toimg`…) aunque `PUBLIC_MODE=false`; los comandos del dueño siguen siendo solo del dueño. Para cerrarlo: `PUBLIC_GROUPS=false`. Si el grupo pide aprobación, queda la solicitud. API: `POST /api/groups/join { link }`.

### 📢 Tu canal de WhatsApp (solo el dueño)
| Comando | Qué hace |
|---|---|
| `.canal https://whatsapp.com/channel/…` | Guarda tu canal (también con `CHANNEL` en `.env`) |
| `.canal` | Respondiendo a un **sticker, foto, GIF o vídeo** → lo publica en el canal. Si el sticker es sonoro, publica el sticker y su nota de voz |
| `.canal risa` · `.canal 3` | Publica el sonoro «risa» o el n.º 3 de `.sonidos` |
| `.canal mudo` | Igual, pero solo el sticker, sin el audio |
| `.canal` (sin nada) | Dice qué canal está puesto y si el bot puede publicar |
| `.canal quitar` | Quita el canal |

Para que el bot pueda publicar, **su número tiene que ser administrador del canal**: en tu teléfono abre el canal › *Info del canal* › *Invitar administradores* › elige el número del bot, y acepta la invitación en el teléfono del bot. En un canal el sticker no suena solo al reenviarlo (el bot no lee los canales), por eso se publica también la nota de voz.

### 🛠️ Herramientas del dueño (para estudiar formatos nuevos de WhatsApp)
| Comando | Qué hace |
|---|---|
| `.captura` | Durante 3 minutos describe cómo viene por dentro un sticker que le reenvíes, incluso los campos que Baileys no conoce. Lo guarda en `data/capturas/` |
| `.prueba` | Responde a un sticker sonoro: manda 3 variantes (sticker real + tu audio, tu sticker + audio real, todo tuyo) y revisa la firma de streaming |
| `.repetir` · `.repetir audio` · `.repetir sticker` | Reenvía el sticker con sonido capturado, tal cual o mezclado con el tuyo |

`npm run capturas` vuelve a describir las capturas (`-- --todo` con todos los valores, `-- --audio` prueba con qué llave se baja el audio y compara la firma de streaming).

### 🎙️ Otros
`.nota` (audio/vídeo → nota de voz) · `.menu` · `.estado` · `.ping`

En **chats privados**, cualquier foto, GIF o vídeo que le mandes al bot sin comando se convierte en sticker automáticamente (`AUTO_STICKER_PRIVATE`).

---

## ⚡ Inicio rápido (5 minutos)

1. Instala **Node.js 20.12+** y **ffmpeg** en el equipo o servidor donde vivirá el bot (debe estar encendido 24/7 para responder).
2. Descarga y prepara el bot:
   ```bash
   git clone https://github.com/AlekingXP/sticker-sonoro-bot.git && cd sticker-sonoro-bot
   npm ci
   cp .env.example .env
   ```
3. Abre `.env` y pon tu número en `OWNER_NUMBERS` (solo dígitos con código de país, ej. `5215512345678`).
4. Comprueba que todo está bien: `npm run check`
5. Arranca: `npm start` y escanea el QR desde el teléfono del bot (*WhatsApp → Dispositivos vinculados → Vincular dispositivo*).
6. Escribe `.menu` en cualquier chat con el bot. Para probar un sticker sonoro: responde a un vídeo con sonido con `.sa`.

> Usa un **número secundario** para el bot (ver *Aviso*). Puede ser el mismo teléfono con WhatsApp Business o una segunda SIM.

---

## 🚀 Instalación

Requisitos: **Node.js 20.12+** y **ffmpeg** (con libwebp, libopus y libx264; las versiones normales los traen).

```bash
git clone https://github.com/AlekingXP/sticker-sonoro-bot.git && cd sticker-sonoro-bot
npm ci                    # instala exactamente las versiones auditadas
cp .env.example .env      # edita OWNER_NUMBERS, PACK_NAME, etc.
npm run check             # diagnóstico: prueba conversiones reales sin conectarse
npm start
```

Instalar ffmpeg:
- **Ubuntu/Debian:** `sudo apt install ffmpeg`
- **Windows:** `winget install ffmpeg` (o define `FFMPEG_PATH` en `.env`)
- **macOS:** `brew install ffmpeg`
- **Termux (Android):** `pkg install nodejs-lts ffmpeg`. Si `sharp` no instala, prueba `npm install --cpu=wasm32 sharp` (no está probado en Termux).

### Vincular el número
- **Con QR** (por defecto): aparece en la terminal. En el teléfono: *WhatsApp → Dispositivos vinculados → Vincular dispositivo*.
- **Con código** (útil en servidores o en el mismo teléfono): pon `PAIRING_NUMBER=5215512345678` en `.env`. El bot imprime un código de 8 caracteres. En el teléfono: *Vincular dispositivo → Vincular con número de teléfono*.

La sesión se guarda en `auth/`. **No la compartas**: da acceso a la cuenta.

### Docker
```bash
cp .env.example .env
docker compose up -d --build
docker compose logs -f      # para ver el QR o el código
```
Los datos persisten en `./bot-data/`.

### En un VPS como servicio
```bash
sudo git clone https://github.com/AlekingXP/sticker-sonoro-bot /opt/sticker-bot
sudo bash /opt/sticker-bot/deploy/instalar-vps.sh
```
Instala ffmpeg y Node 22 (de nodejs.org, con su huella comprobada), crea el usuario `stickerbot`, guarda la sesión y los datos en `/var/lib/sticker-bot`, activa la API solo local con un token nuevo y deja el servicio `sticker-bot` encendido. Te pregunta tu número, el del bot y el enlace de tu canal. El código para vincular sale en `sudo journalctl -u sticker-bot -f`.

### Mantenerlo encendido sin Docker
```bash
npm i -g pm2 && pm2 start src/index.js --name sticker-bot && pm2 save
```

---

## 🛰️ Control remoto desde tu panel (AlexRPJ)

El bot trae una **API HTTP opcional** para manejarlo desde un panel web como AlexRPJ:

- ver si está conectado y mostrar el **QR** o pedir un **código de vinculación**;
- **pausar o reanudar** el bot y cambiar ajustes en caliente (paquete, autor, prefijos, límites…);
- listar, **escuchar**, renombrar y borrar stickers sonoros, o **crearlos desde el panel**;
- **enviar** textos, stickers y sonoros a cualquier chat, grupo o **a tu canal**;
- recibir **avisos firmados** (webhooks) y **eventos en vivo**: conectado/desconectado, QR nuevo, sonoro creado, errores.

Activarla:
```bash
npm run token     # genera API_TOKEN y WEBHOOK_SECRET
```
Pon en `.env` `API_ENABLED=true` y el `API_TOKEN` generado, y reinicia. La API queda en `http://127.0.0.1:8787/api`.

- 📖 Guía completa (rutas, eventos, HTTPS, ejemplos): **[docs/API.md](docs/API.md)**
- 🧩 Cliente listo para copiar en AlexRPJ: **[examples/alexrpj-client.js](examples/alexrpj-client.js)**
- 📨 Receptor de avisos con verificación de firma: **[examples/webhook-receiver.js](examples/webhook-receiver.js)**

Por seguridad la API viene **apagada**, escucha **solo en tu equipo**, exige un token de 32+ caracteres, bloquea IPs tras 10 intentos fallidos, limita los envíos por minuto y **no puede leer tus conversaciones**.

---

## ⚙️ Configuración (`.env`)

| Variable | Por defecto | Descripción |
|---|---|---|
| `OWNER_NUMBERS` | — | Dueños, separados por comas (solo dígitos con código de país) |
| `PUBLIC_GROUPS` | `true` | En grupos cualquiera puede usar los comandos aunque `PUBLIC_MODE=false` |
| `GROUP_GREETING` | `true` | Al entrar a un grupo por su link, saluda y explica cómo usarlo |
| `SHARED_NUMBER` | `false` | `true` si el bot usa el mismo número que otro asistente: ignora lo que esa cuenta manda desde sus otros dispositivos |
| `CHANNEL` | — | Tu canal de WhatsApp para `.canal` (enlace o `…@newsletter`); el bot debe ser administrador |
| `PAIRING_NUMBER` | — | Si se define, vincula con código en vez de QR |
| `PREFIXES` | `.,!,/,#` | Prefijos de comando |
| `PACK_NAME` / `PACK_AUTHOR` | `Sticker Sonoro Bot` / `{name}` | Metadatos. `{name}` = nombre de quien lo pide |
| `PUBLIC_MODE` | `true` | `false` = solo responde a los dueños |
| `AUTO_STICKER_PRIVATE` | `true` | Sticker automático por privado |
| `AUTO_PLAY_DEFAULT` | `true` | Reproducción automática por defecto en cada chat |
| `MAX_STICKER_SECONDS` | `10` | Duración de los animados (máx. 10) |
| `MAX_AUDIO_SECONDS` | `30` | Duración máxima del audio de un sonoro |
| `MAX_DOWNLOAD_MB` | `50` | Tamaño máximo de archivo a procesar |
| `PENDING_TIMEOUT_SEC` | `120` | Tiempo para mandar la 2.ª parte de un `.sa` |
| `PLAY_COOLDOWN_SEC` / `USER_COOLDOWN_SEC` | `3` / `3` | Anti-spam |
| `MAX_JOBS` | nº CPUs (máx. 4) | Conversiones simultáneas |
| `NORMALIZE_AUDIO` / `TRIM_SILENCE` | `true` / `true` | Procesado de audio |
| `REACTIONS` | `true` | Reacciones ⏳ ✅ ❌ |
| `FETCH_WA_VERSION` | `true` | Leer la versión de WhatsApp Web del repo oficial de Baileys (`false` = no conectarse a GitHub) |
| `AUTH_DIR` / `DATA_DIR` | `auth` / `data` | Rutas de sesión y datos |
| `FFMPEG_PATH` | `ffmpeg` | Ruta a ffmpeg |
| `LOG_LEVEL` / `BAILEYS_LOG_LEVEL` | `info` / `silent` | Registro |
| `API_*` / `WEBHOOK_*` | apagado | API de control y avisos: ver [docs/API.md](docs/API.md) |

---

## 🧱 Estructura

```
src/
  index.js          Conexión (QR/código), reconexión, eventos
  config.js         Lectura de .env
  check.js          Diagnóstico (npm run check)
  settings.js       Ajustes editables en caliente (validados con lista blanca)
  api/
    server.js       API HTTP de control remoto (token, límites, CORS, SSE)
    webhooks.js     Avisos firmados con HMAC y reintentos
  tools/token.js    Generador de secretos (npm run token)
  bot/
    bot.js          Enrutado, sesiones de .sa, reproducción automática, permisos, envíos
    commands.js     Todos los comandos y el menú
    message.js      Lectura de mensajes de Baileys (citas, efímeros, ver una vez, documentos…)
  lib/
    media.js        Imagen/GIF/vídeo → WebP, sticker → imagen/vídeo, audio → nota de voz
    webp.js         Contenedor RIFF/WebP y metadatos EXIF de stickers (JS puro)
    ffmpeg.js       Ejecución de ffmpeg con tiempos límite y sondeo de archivos
    channel.js      Canal de WhatsApp: enlace/JID, nombre y si el bot es administrador
    store.js        Base de datos JSON con escritura atómica + audios en disco
    util.js         Cola de trabajos, LRU, anti-spam
examples/          Cliente para AlexRPJ y receptor de avisos
docs/API.md        Documentación de la API
test/              Pruebas (node --test)
```

Datos guardados en `data/`: `db.json` (vínculos sticker → audio, ajustes por chat, estadísticas) y `sounds/` (audios `.ogg` y copia de cada sticker sonoro `.webp`).

## 🧪 Pruebas

```bash
npm test
```
Generan sus propios vídeos, fotos y audios con ffmpeg y comprueban, entre otras cosas, que:
- todos los stickers miden 512×512, pesan menos que el límite y llevan EXIF válido;
- un vídeo de 12 s se recorta a ≤ 10 s y cada frame dura ≥ 8 ms;
- el flujo `.sa` completo (1 y 2 pasos) guarda el vínculo y que al reenviar el sticker otro usuario suena el audio citándolo;
- se respetan permisos, anti-spam, modo privado, LID y persistencia.

---

## ❓ Problemas frecuentes

- **"ffmpeg no está disponible"**: instálalo o pon su ruta en `FFMPEG_PATH`. `npm run check` te dice qué falta.
- **El sticker sonoro no suena**: el bot tiene que estar en ese chat, `.autoaudio` debe estar `on` y hay un enfriamiento de `PLAY_COOLDOWN_SEC` por chat. Si editaste el sticker con otra app, cambia su huella: vuelve a vincularlo con `.sa`.
- **"Conexión reemplazada"**: el bot se está ejecutando dos veces con la misma sesión. Deja solo una.
- **Se cerró la sesión**: el bot borra `auth/` y muestra un QR nuevo.

## 🔒 Seguridad

En npm han circulado **copias maliciosas de Baileys**. La más conocida es *lotusbail*: más de 56 000 descargas, robaba la sesión, los mensajes y los contactos, y dejaba vinculado el dispositivo del atacante. Hay más de 160 nombres de paquetes parecidos. Por eso este proyecto:

- **No copia código de otros bots**: todo `src/` está escrito desde cero.
- **Usa solo el Baileys oficial** (`@whiskeysockets/baileys`, del repo `WhiskeySockets/Baileys`). `npm run check` lo verifica y avisa si aparece cualquier otro paquete "tipo Baileys" en `node_modules`.
- **Fija versiones exactas** con integridad verificada en `package-lock.json`. Todas vienen de `registry.npmjs.org`.
- **Bloquea los scripts de instalación** de las dependencias (`.npmrc` → `ignore-scripts=true`), la vía típica del malware en npm. Ninguna dependencia los necesita.
- **Protege la sesión**: la carpeta `auth/` se crea con permisos solo para tu usuario.

**Auditoría hecha sobre esta versión:**
- `npm audit`: 0 vulnerabilidades.
- `npm audit signatures`: 78/78 paquetes con firma del registro verificada.
- Baileys, libsignal, sharp, pino y protobufjs tienen **prueba de procedencia** (SLSA): npm certifica que se compilaron en GitHub Actions desde sus repos oficiales.
- `whatsapp-rust-bridge` (cifrado Signal en WebAssembly, dependencia directa de Baileys): revisado a mano. Su WebAssembly solo importa funciones de cifrado, logs y números aleatorios, y no contiene URLs ni nombres de APIs de red. El código que lo envuelve no importa nada externo.
- Escaneo de todas las dependencias buscando webhooks de Discord o Telegram, pastebin, ngrok, lectura de credenciales y código ofuscado: **nada**.
- Prueba en ejecución registrando cada conexión: el bot **solo** se conecta a `web.whatsapp.com` y a `raw.githubusercontent.com` (una lectura del número de versión en el repo oficial de Baileys; desactívala con `FETCH_WA_VERSION=false`).
- Nuestro código no hace ninguna conexión de red. Solo ejecuta ffmpeg **sin shell** y con los argumentos como lista, así que no hay inyección de comandos.

Para repetir la auditoría tú mismo:
```bash
npm ci            # instala exactamente lo del package-lock.json
npm run audit     # vulnerabilidades + firmas y procedencia
npm run check     # Baileys oficial, sin forks, conversiones de prueba
```

Buenas prácticas:
- Nunca instales "versiones mejoradas" de Baileys de terceros (`*bail*`, `baileys-pro`, `@alguien/baileys`…).
- No compartas la carpeta `auth/`: quien la tenga controla la cuenta.
- Revisa de vez en cuando *WhatsApp → Dispositivos vinculados* y cierra lo que no reconozcas.

## ⚖️ Aviso

Este proyecto usa [Baileys](https://github.com/WhiskeySockets/Baileys), una librería **no oficial** de WhatsApp Web. Automatizar una cuenta personal va contra los Términos de WhatsApp y puede acabar en **bloqueo del número**. Usa un número secundario, no envíes spam y úsalo bajo tu responsabilidad.

## 🙏 Créditos

- [Baileys](https://github.com/WhiskeySockets/Baileys) (MIT): conexión con WhatsApp.
- [sharp](https://sharp.pixelplumbing.com/) y [FFmpeg](https://ffmpeg.org/): procesado de imagen, vídeo y audio.
- Especificación de stickers de [WhatsApp/stickers](https://github.com/WhatsApp/stickers) y el formato EXIF de metadatos que popularizó la comunidad (p. ej. *wa-sticker-formatter*). Aquí está reimplementado desde cero.

Licencia MIT.
