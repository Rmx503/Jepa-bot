/** Definición de comandos. Cada comando recibe { bot, m, args, argText }. */
import { UserError } from '../lib/errors.js';
import { addStickerMetadata, readStickerMetadata, isAnimatedWebp } from '../lib/webp.js';
import { fold, formatDuration, sha256b64 } from '../lib/util.js';
import { isVisual, isSound } from './message.js';
import { parseChannelRef } from '../lib/channel.js';

const MUTE_WORDS = new Set(['mudo', 'sinaudio', 'sinsonido', 'silencio', 'solo']);
const REMOVE_WORDS = new Set(['quitar', 'borrar', 'off', 'ninguno']);

const MODE_WORDS = {
  crop: 'crop', recortar: 'crop', recorte: 'crop', recortado: 'crop', cuadrado: 'crop', c: 'crop',
  circle: 'circle', circulo: 'circle', redondo: 'circle', round: 'circle', r: 'circle',
  normal: 'contain', completo: 'contain', full: 'contain'
};

/** Extrae el modo (".s crop", ".s -c", ".s circulo") y deja el resto como texto. */
export function parseModeArgs(args) {
  let mode = 'auto'; // videos/GIF: llenan el cuadro; fotos: completas (media.createSticker)
  const rest = [];
  args.forEach((arg, i) => {
    const flag = arg.startsWith('-');
    const word = MODE_WORDS[fold(arg).replace(/^-+/, '')];
    if (word && (flag || (i === 0 && rest.length === 0))) mode = word;
    else rest.push(arg);
  });
  return { mode, rest: rest.join(' ').trim() };
}

export function buildCommands(bot) {
  const p = () => bot.prefix;

  return [
    {
      name: 'menu',
      aliases: ['help', 'ayuda', 'comandos', 'start', 'inicio'],
      description: 'Muestra esta ayuda',
      run: ({ m }) => bot.reply(m, menuText(bot))
    },

    {
      name: 's',
      aliases: ['sticker', 'stiker', 'stk', 'st', 'fsticker'],
      heavy: true,
      description: 'Foto/GIF/vídeo → sticker',
      async run({ m, args, auto }) {
        const src = [m.media, m.quoted?.media].find(isVisual);
        if (!src) {
          if (isSound(m.media) || isSound(m.quoted?.media)) {
            throw new UserError(`Eso es un audio 🎵. Para un sticker con sonido usa *${p()}sa* (mira *${p()}menu*).`);
          }
          return bot.reply(m, `📌 Envía o responde a una *foto, GIF o vídeo* con *${p()}s*\nEj.: _${p()}s_, _${p()}s crop_, _${p()}s circulo_, _${p()}s Mi pack|Mi nombre_`);
        }
        const { mode, rest } = parseModeArgs(args);
        await bot.react(m, '⏳');
        const buffer = await bot.download(src);
        const st = await bot.cpu(() =>
          bot.media.createSticker(buffer, { mode, maxSeconds: bot.config.maxStickerSeconds, ...bot.packFor(m, rest), emojis: ['✨'] })
        );
        await bot.sendSticker(m, st.webp, st.animated);
        bot.store.bump('stickers');
        bot.events.publish('sticker.created', { chat: m.chat, animated: st.animated, auto: !!auto, source: 'whatsapp' });
        // Si era un sticker sonoro, el nuevo conserva el sonido.
        if (src.kind === 'sticker' && src.fileSha256) await bot.store.copySound(src.fileSha256, sha256b64(st.webp), st.webp);
        await bot.react(m, '✅');
        if (st.cut && !auto) await bot.reply(m, `✂️ Lo recorté a ${bot.config.maxStickerSeconds}s: es el máximo que WhatsApp permite en stickers animados.`);
      }
    },

    {
      name: 'sa',
      aliases: ['sonoro', 'stickersonoro', 'ssonoro', 'stickeraudio', 'audiosticker', 'sas', 'ss'],
      heavy: true,
      description: 'Sticker sonoro (sticker + audio que suena al enviarlo)',
      async run({ m, args }) {
        // Por defecto, el video que sea: hasta SA_MAX_SECONDS (60 s), recortado y comprimido solo. «corto» = 10 s
        // con más calidad. («largo» se acepta y no cambia nada.)
        // «todo»/«entero»: el video completo en 1 MB, bajando la calidad lo justo para que quepa.
        const LEN_WORDS = ['largo', 'long', 'minuto', 'corto', 'short', 'todo', 'entero', 'all'];
        const long = !args.some((a) => ['corto', 'short'].includes(fold(a)));
        const whole = long && args.some((a) => ['todo', 'entero', 'all'].includes(fold(a)));
        // Un número («.sa todo 30», «.sa 20s») = duración máxima en segundos.
        const secArg = args.find((a) => /^\d{1,3}s?$/i.test(a));
        const seconds = secArg ? Math.max(3, Math.min(bot.config.soundStickerSeconds, Number.parseInt(secArg, 10))) : null;
        const { mode, rest } = parseModeArgs(args.filter((a) => !LEN_WORDS.includes(fold(a)) && a !== secArg));
        const name = rest.slice(0, 40) || null;
        const candidates = [m.media, m.quoted?.media].filter(Boolean);
        const visualMedia = candidates.find(isVisual) || null;
        const soundMedia = candidates.find(isSound) || null;

        if (!visualMedia && !soundMedia) {
          return bot.reply(
            m,
            [
              '🔊 *Sticker sonoro* — elige una forma:',
              `1️⃣ Responde a un *vídeo con sonido* con *${p()}sa* → listo en un paso.`,
              `2️⃣ Responde a una *foto, GIF o sticker* con *${p()}sa* y después envía el *audio*.`,
              `3️⃣ Responde a un *audio/nota de voz* con *${p()}sa* y después envía la *imagen*.`,
              `El video puede durar lo que sea: lo recorto a ${bot.config.soundStickerSeconds}s si hace falta.`,
              `Opcional: _${p()}sa nombre_ · _${p()}sa todo_ (el video entero, con menos calidad) · _${p()}sa circulo_ · _${p()}sa completo_ (sin recortar los lados) · _${p()}sa corto_ (10 s, más calidad) · _${p()}sa 20_ (máximo 20 s)`
            ].join('\n')
          );
        }

        await bot.react(m, '⏳');
        const visual = visualMedia ? { media: visualMedia, buffer: await bot.download(visualMedia) } : null;
        let audio = soundMedia ? { media: soundMedia, buffer: await bot.download(soundMedia) } : null;
        if (visual && !audio && visualMedia.kind === 'video' && (await bot.media.hasAudioTrack(visual.buffer))) {
          audio = { media: visualMedia, buffer: visual.buffer };
        }

        if (visual && audio) return bot.createSonoro(m, { visual, audio, name, mode, long, whole, seconds });

        const secs = bot.config.pendingTimeoutSec;
        if (visual) {
          bot.startPending(m, { need: 'audio', visual, name, mode, long, whole, seconds });
          await bot.react(m, '🎙️');
          return bot.reply(m, `🎙️ ¡Listo! Ahora *envía el audio* (nota de voz, canción o vídeo con sonido) en los próximos ${secs}s.\nEscribe *${p()}cancelar* para salir.`);
        }
        bot.startPending(m, { need: 'visual', audio, name, mode, long, whole, seconds });
        await bot.react(m, '🖼️');
        return bot.reply(m, `🖼️ ¡Tengo el audio! Ahora *envía la foto, GIF, vídeo o sticker* en los próximos ${secs}s.\nEscribe *${p()}cancelar* para salir.`);
      }
    },

    {
      name: 'cancelar',
      aliases: ['cancel', 'salir'],
      description: 'Cancela un sticker sonoro a medias',
      run: ({ m }) =>
        bot.reply(m, bot.clearPending(bot.pendingKey(m)) ? '👌 Cancelado.' : 'No tienes nada pendiente.')
    },

    {
      name: 'take',
      aliases: ['robar', 'wm', 'steal', 'renombrar'],
      heavy: true,
      description: 'Cambia paquete/autor de un sticker',
      async run({ m, argText }) {
        const src = [m.quoted?.media, m.media].find((x) => x?.kind === 'sticker');
        if (!src) return bot.reply(m, `📌 Responde a un *sticker* con *${p()}take Paquete|Autor*`);
        await bot.react(m, '⏳');
        const buffer = await bot.download(src);
        const emojis = readStickerMetadata(buffer)?.emojis;
        let webp;
        try {
          webp = addStickerMetadata(buffer, { ...bot.packFor(m, argText), emojis });
        } catch {
          throw new UserError('Ese sticker tiene un formato raro y no lo puedo modificar.');
        }
        await bot.sendSticker(m, webp, isAnimatedWebp(webp));
        const kept = src.fileSha256 ? await bot.store.copySound(src.fileSha256, sha256b64(webp), webp) : null;
        await bot.react(m, '✅');
        if (kept) await bot.reply(m, '🔊 Conservé su sonido: el nuevo sticker también suena.');
      }
    },

    {
      name: 'toimg',
      aliases: ['img', 'imagen', 'tovid', 'tovideo', 'aimg'],
      heavy: true,
      description: 'Sticker → imagen (o vídeo si es animado)',
      async run({ m }) {
        const src = [m.quoted?.media, m.media].find((x) => x?.kind === 'sticker');
        if (!src) return bot.reply(m, `📌 Responde a un *sticker* con *${p()}toimg*`);
        await bot.react(m, '⏳');
        const buffer = await bot.download(src);
        const out = await bot.cpu(() => bot.media.stickerToMedia(buffer));
        if (out.kind === 'image') await bot.send(m.chat, { image: out.buffer, mimetype: 'image/jpeg' }, bot.sendOptions(m));
        else await bot.send(m.chat, { video: out.buffer, gifPlayback: true, mimetype: 'video/mp4' }, bot.sendOptions(m));
        await bot.react(m, '✅');
      }
    },

    {
      name: 'nota',
      aliases: ['ptt', 'vn', 'tovn', 'voz', 'toaudio', 'audio'],
      heavy: true,
      description: 'Audio/vídeo → nota de voz',
      async run({ m }) {
        const src = [m.quoted?.media, m.media].find((x) => isSound(x) || x?.kind === 'video');
        if (!src) return bot.reply(m, `📌 Responde a un *audio o vídeo* con *${p()}nota*`);
        await bot.react(m, '⏳');
        const buffer = await bot.download(src);
        const cfg = bot.config;
        const voice = await bot.cpu(() =>
          bot.media.toVoiceNote(buffer, { maxSeconds: Math.max(cfg.maxAudioSeconds, 300), normalize: cfg.normalizeAudio, trimSilence: false })
        );
        await bot.sendVoice(m, voice);
        await bot.react(m, '✅');
      }
    },

    {
      name: 'sonidos',
      aliases: ['lista', 'sounds', 'listasonidos', 'missonidos', 'sonoros'],
      description: 'Lista los stickers sonoros (y reenvía uno con su número)',
      async run({ m, args }) {
        const list = m.isGroup
          ? bot.store.listSounds((s) => s.chat === m.chat)
          : bot.store.listSounds((s) => bot.sameUser(m, s) || s.chat === m.chat);
        if (!list.length) return bot.reply(m, `Aún no hay stickers sonoros aquí. Crea uno con *${p()}sa* 🔊`);
        const n = Number.parseInt(args[0], 10);
        if (Number.isFinite(n)) {
          const item = list[n - 1];
          if (!item) return bot.reply(m, `No existe el n.º ${n}. Hay ${list.length}.`);
          await bot.sendSonoro(m.chat, item.sha, bot.sendOptions(m));
          return;
        }
        const lines = list.slice(0, 30).map((s, i) => `${i + 1}. ${s.name ? `*${s.name}*` : '_sin nombre_'} · ${s.seconds}s · ▶️ ${s.plays}`);
        if (list.length > 30) lines.push(`… y ${list.length - 30} más`);
        return bot.reply(m, `🔊 *Stickers sonoros* (${list.length})\n${lines.join('\n')}\n\n_${p()}sonidos 3_ reenvía el n.º 3 para guardarlo en favoritos.`);
      }
    },

    {
      name: 'quitarsonido',
      aliases: ['unlink', 'delsonido', 'borrarsonido', 'sinsonido', 'desvincular'],
      description: 'Quita el sonido de un sticker',
      async run({ m }) {
        const src = [m.quoted?.media, m.media].find((x) => x?.kind === 'sticker');
        if (!src?.fileSha256) return bot.reply(m, `📌 Responde a un *sticker sonoro* con *${p()}quitarsonido*`);
        const entry = bot.store.sound(src.fileSha256);
        if (!entry) return bot.reply(m, 'Ese sticker no tiene sonido vinculado.');
        if (!(await bot.canManage(m, entry))) return bot.reply(m, '🔒 Solo quien lo creó, un admin del grupo o el dueño del bot puede quitarlo.');
        const info = bot.sonoroInfo(src.fileSha256);
        await bot.store.removeSound(src.fileSha256);
        bot.events.publish('sonoro.deleted', { id: info.id, chat: m.chat, source: 'whatsapp' });
        return bot.reply(m, '🔇 Sonido eliminado de ese sticker.');
      }
    },

    {
      name: 'autoaudio',
      aliases: ['autosonido', 'autoplay'],
      description: 'Activa/desactiva que los stickers sonoros suenen solos en este chat',
      async run({ m, args }) {
        const arg = fold(args[0] || '');
        const current = bot.autoPlayEnabled(m.chat);
        if (!['on', 'off', 'si', 'no', '1', '0', 'activar', 'desactivar'].includes(arg)) {
          return bot.reply(m, `🔊 Reproducción automática: *${current ? 'activada' : 'desactivada'}*.\nUsa *${p()}autoaudio on* u *${p()}autoaudio off*.`);
        }
        if (m.isGroup && !(bot.isOwner(m) || (await bot.isAdmin(m)))) {
          return bot.reply(m, '🔒 En grupos solo los admins pueden cambiar esto.');
        }
        const on = ['on', 'si', '1', 'activar'].includes(arg);
        bot.store.setChat(m.chat, { autoplay: on });
        return bot.reply(m, on ? '🔊 Los stickers sonoros sonarán solos en este chat.' : '🔇 Listo, los stickers sonoros ya no sonarán aquí.');
      }
    },

    {
      name: 'canal',
      aliases: ['channel', 'alcanal', 'publicar', 'publica'],
      ownerOnly: true,
      heavy: true,
      description: 'Publica un sticker en tu canal de WhatsApp',
      async run({ m, args }) {
        // Configurar: «.canal https://whatsapp.com/channel/…» · «.canal quitar»
        const ref = args.length === 1 ? parseChannelRef(args[0]) : null;
        if (ref) {
          const before = bot.config.channel;
          bot.setChannel(args[0]);
          let info;
          try {
            info = await bot.channelInfo({ fresh: true });
          } catch (err) {
            bot.setChannel(before);
            throw err;
          }
          const tip = info.canPost
            ? `Responde a un sticker, foto, GIF o vídeo con *${p()}canal* y lo publico ahí.`
            : '⚠️ Pero el número del bot todavía no es administrador: invítalo desde Info del canal › Invitar administradores y acepta en el teléfono del bot.';
          return bot.reply(m, `📢 Canal guardado: *${info.name || info.id}*.
${tip}`);
        }
        if (args.length === 1 && REMOVE_WORDS.has(fold(args[0]))) {
          bot.setChannel('');
          return bot.reply(m, '👌 Quité el canal. Ya no publico en ninguno.');
        }

        const muted = args.some((a) => MUTE_WORDS.has(fold(a)));
        const rest = args.filter((a) => !MUTE_WORDS.has(fold(a)));
        const src = [m.quoted?.media, m.media].find(isVisual);

        // Lo que respondiste (o mandaste con .canal en el pie)
        if (src) {
          await bot.react(m, '⏳');
          let posted;
          let what = 'el sticker';
          const entry = src.kind === 'sticker' && src.fileSha256 ? bot.store.sound(src.fileSha256) : null;
          if (entry) {
            posted = await bot.postSonoroToChannel(src.fileSha256, { withAudio: !muted });
            if (!muted) what = 'el sticker sonoro (sticker + su audio)';
          } else if (src.kind === 'sticker') {
            const webp = await bot.download(src);
            posted = await bot.postStickerToChannel(webp, isAnimatedWebp(webp));
          } else {
            const { mode, rest: packText } = parseModeArgs(rest);
            const buffer = await bot.download(src);
            const st = await bot.cpu(() =>
              bot.media.createSticker(buffer, { mode, maxSeconds: bot.config.maxStickerSeconds, ...bot.packFor(m, packText), emojis: ['✨'] })
            );
            posted = await bot.postStickerToChannel(st.webp, st.animated);
            bot.store.bump('stickers');
            bot.events.publish('sticker.created', { chat: posted.channel.id, animated: st.animated, source: 'whatsapp' });
          }
          await bot.react(m, '✅');
          return bot.reply(m, `📢 Publiqué ${what} en *${posted.channel.name || 'tu canal'}*.`);
        }

        // Un sonoro guardado, por número (el de .sonidos) o por nombre
        const wanted = rest.join(' ').trim();
        if (wanted) {
          const list = bot.store.listSounds();
          const n = /^\d+$/.test(wanted) ? Number.parseInt(wanted, 10) : NaN;
          const key = fold(wanted);
          const item = Number.isFinite(n)
            ? list[n - 1]
            : list.find((s) => s.name && fold(s.name) === key) || list.find((s) => s.name && fold(s.name).includes(key));
          if (!item) {
            return bot.reply(m, `No encontré el sonoro «${wanted}». Mira la lista con *${p()}sonidos*, o responde a un sticker con *${p()}canal*.`);
          }
          await bot.react(m, '⏳');
          const posted = await bot.postSonoroToChannel(item.sha, { withAudio: !muted });
          await bot.react(m, '✅');
          return bot.reply(m, `📢 Publiqué ${item.name ? `*${item.name}*` : 'el sonoro'} en *${posted.channel.name || 'tu canal'}*.`);
        }

        // Sin nada: cómo está el canal y cómo se usa
        const info = await bot.channelInfo({ fresh: true });
        return bot.reply(
          m,
          [
            `📢 Canal: *${info.name || info.id}*${info.subscribers != null ? ` · ${info.subscribers} seguidores` : ''}`,
            info.canPost ? '✅ El bot es administrador y puede publicar.' : '⚠️ El bot no es administrador: invítalo desde Info del canal › Invitar administradores y acepta en el teléfono del bot.',
            '',
            `• Responde a un sticker, foto, GIF o vídeo con *${p()}canal*`,
            `• *${p()}canal risa* publica el sonoro «risa» · *${p()}canal 3* el n.º 3 de *${p()}sonidos*`,
            `• Añade *mudo* para publicar solo el sticker, sin su audio`,
            `• *${p()}canal <enlace>* cambia el canal · *${p()}canal quitar* lo quita`
          ].join('\n')
        );
      }
    },

    {
      name: 'unirse',
      aliases: ['entrar', 'join', 'unete', 'únete', 'grupo'],
      ownerOnly: true,
      description: 'Entra a un grupo con su link (o mándame el link solo por privado)',
      async run({ m, argText }) {
        const text = argText || m.quoted?.text || '';
        const g = await bot.joinGroup(text);
        return bot.reply(m, `✅ Entré al grupo *${g.subject || 'sin nombre'}*. Ahí cualquiera puede usar mis comandos.`);
      }
    },

    {
      name: 'prueba',
      aliases: ['pruebas', 'diagnostico', 'test'],
      ownerOnly: true,
      heavy: true,
      description: 'Todas las pruebas del sticker con sonido de una vez (responde a un sticker sonoro)',
      async run({ m }) {
        const src = [m.quoted?.media, m.media].find((x) => x?.kind === 'sticker');
        const sha = src?.fileSha256 && bot.store.sound(src.fileSha256) ? src.fileSha256 : null;
        if (!sha) return bot.reply(m, `📌 Responde a un *sticker sonoro* (de los que hice con *${p()}sa*) con *${p()}prueba*.`);
        if (!(await bot.capturedSoundSticker())) {
          return bot.reply(m, `Primero necesito uno real: escribe *${p()}captura* y reenvíame un sticker con sonido de WhatsApp.`);
        }
        await bot.react(m, '⏳');
        const entry = bot.store.sound(sha);
        await bot.reply(m, '🧪 *Prueba 1 de 3*: imagen del sticker real con *TU audio*. Toca la bocina.');
        await bot.replayCapturedSoundSticker(m.chat, { mode: 'audio', sha });
        await bot.reply(m, '🧪 *Prueba 2 de 3*: *TU imagen* con el audio del sticker real. Toca la bocina.');
        await bot.replayCapturedSoundSticker(m.chat, { mode: 'sticker', sha });
        await bot.reply(m, '🧪 *Prueba 3 de 3*: *todo tuyo* (imagen y audio). Toca la bocina.');
        const webp = await bot.store.readSticker(entry);
        await bot.sendSoundStickerTo(m.chat, webp, isAnimatedWebp(webp), await bot.store.readSoundAudio(entry));
        const recipe = await bot.checkSidecarRecipe();
        const sidecar =
          recipe === null ? 'no pude revisarla' : recipe === '' ? 'ninguna receta coincide ❌' : `coincide la receta «${recipe}» ✅`;
        await bot.react(m, '✅');
        return bot.reply(m, `📋 Firma de streaming del audio: ${sidecar}.\n\n*Dime cuáles sonaron:* 1, 2 y/o 3, y si en cada una sonó TU voz o la del sticker real.`);
      }
    },

    {
      name: 'repetir',
      aliases: ['replay', 'repite'],
      ownerOnly: true,
      description: 'Reenvía tal cual el último sticker con sonido capturado (prueba)',
      heavy: true,
      async run({ m, args }) {
        // .repetir · .repetir audio (sticker real + nuestro audio) · .repetir sticker (nuestro sticker + audio real)
        const mode = { audio: 'audio', sonido: 'audio', sticker: 'sticker', imagen: 'sticker' }[fold(args[0] || '')] || 'igual';
        const src = [m.quoted?.media, m.media].find((x) => x?.kind === 'sticker');
        const sha = src?.fileSha256 && bot.store.sound(src.fileSha256) ? src.fileSha256 : null;
        await bot.react(m, '⏳');
        const ok = await bot.replayCapturedSoundSticker(m.chat, { mode, sha });
        if (!ok) return bot.reply(m, `No tengo ningún sticker con sonido capturado. Usa *${p()}captura* y reenvíame uno.`);
        return bot.react(m, '✅');
      }
    },

    {
      name: 'captura',
      aliases: ['capturar', 'capture', 'debugsticker'],
      ownerOnly: true,
      description: 'Muestra cómo viene por dentro un sticker (para los stickers con sonido nuevos)',
      run: ({ m, args }) => {
        if (['off', 'parar', 'stop', 'no'].includes(fold(args[0] || ''))) {
          bot.capture.stop();
          return bot.reply(m, '👌 Captura apagada.');
        }
        bot.capture.start(m.chat);
        bot.captureReported = false;
        clearTimeout(bot.captureEndTimer);
        bot.captureEndTimer = setTimeout(() => {
          if (!bot.captureReported) {
            bot.safe(() => bot.reply(m, '📡 Pasaron 3 minutos y no me llegó ningún sticker aquí: WhatsApp no se lo entregó al bot. Mándale captura de esto a quien programa el bot.'));
          }
        }, 3 * 60 * 1000);
        bot.captureEndTimer.unref?.();
        return bot.reply(
          m,
          '📡 Captura encendida 3 minutos. Ahora *reenvíame aquí un sticker con sonido* (de los nuevos de WhatsApp, los del iconito de bocina). Te contesto cómo viene por dentro, sin datos privados.'
        );
      }
    },

    {
      name: 'estado',
      aliases: ['stats', 'info', 'status'],
      description: 'Estadísticas del bot',
      run: ({ m }) => {
        const st = bot.store.data.stats;
        const mem = process.memoryUsage().rss / 1024 / 1024;
        return bot.reply(
          m,
          [
            `🤖 *${bot.config.botName}*`,
            `⏱️ Activo: ${formatDuration(Date.now() - bot.startedAt)}`,
            `🖼️ Stickers creados: ${st.stickers}`,
            `🔊 Sonoros: ${Object.keys(bot.store.data.sounds).length} · reproducidos: ${st.plays}`,
            `⚙️ Cola: ${bot.cpu.active()} en curso, ${bot.cpu.pending()} en espera · RAM ${mem.toFixed(0)} MB`,
            `🔁 Autoaudio aquí: ${bot.autoPlayEnabled(m.chat) ? 'on' : 'off'}`
          ].join('\n')
        );
      }
    },

    {
      name: 'ping',
      aliases: ['p'],
      description: 'Comprueba que el bot responde',
      run: ({ m }) => {
        const ts = Number(m.msg.messageTimestamp || 0) * 1000;
        const lag = ts ? `${Math.max(0, Date.now() - ts)} ms` : 'ok';
        return bot.reply(m, `🏓 Pong (${lag})`);
      }
    }
  ];
}

export function menuText(bot) {
  const p = bot.prefix;
  return [
    `🎨 *${bot.config.botName}*`,
    '',
    '*🖼️ Stickers*',
    `• *${p}s* — envía o responde a una foto, GIF o vídeo`,
    `   _${p}s completo_ deja el video entero · _${p}s circulo_ redondo · _${p}s Pack|Autor_`,
    `• *${p}take Pack|Autor* — cambia el paquete/autor de un sticker`,
    `• *${p}toimg* — sticker → imagen (o vídeo si es animado)`,
    '',
    '*🔊 Stickers con sonido*',
    `• *${p}sa* — responde a un vídeo con sonido y te lo mando como sticker con bocina 🔈`,
    `   o a una foto/GIF/sticker/audio y te pido la otra parte`,
    `   _${p}sa nombre_ le pone nombre · _${p}sa circulo_ redondo`,
    `• *${p}sonidos* — lista (_${p}sonidos 2_ reenvía el n.º 2)`,
    `• *${p}quitarsonido* — responde a un sticker para quitarle el audio`,
    `• *${p}autoaudio on/off* — que suenen solos en este chat`,
    `• *${p}cancelar* — cancela un sonoro a medias`,
    '',
    '*👥 Grupos* (solo el dueño)',
    `• Mándame por privado el link de un grupo (o *${p}unirse link*) y entro solo`,
    '   En los grupos cualquiera puede usar mis comandos',
    '',
    '*📢 Tu canal* (solo el dueño)',
    `• *${p}canal* — responde a un sticker, foto o vídeo y lo publico en tu canal`,
    `   _${p}canal risa_ publica un sonoro · _${p}canal mudo_ sin audio`,
    '',
    '*🎙️ Otros*',
    `• *${p}nota* — audio/vídeo → nota de voz`,
    `• *${p}estado* · *${p}ping*`,
    '',
    '💡 Guarda tus stickers con sonido en ⭐ favoritos: suenan en cualquier chat al tocar la bocina.',
    bot.config.autoStickerPrivate ? '💡 Por privado, cualquier foto o vídeo que me mandes se vuelve sticker.' : ''
  ]
    .filter((l, i, arr) => !(l === '' && arr[i - 1] === '') && !(l === '' && i === arr.length - 1))
    .join('\n')
    .trim();
}
