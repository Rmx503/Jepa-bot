/** Jepa Bot — comandos */
import { UserError } from '../lib/errors.js';
import { addStickerMetadata, readStickerMetadata, isAnimatedWebp } from '../lib/webp.js';
import { fold, formatDuration, sha256b64 } from '../lib/util.js';
import { isVisual, isSound } from './message.js';
import { parseChannelRef } from '../lib/channel.js';

const MUTE_WORDS = new Set(['mudo','sinaudio','sinsonido','silencio','solo']);
const REMOVE_WORDS = new Set(['quitar','borrar','off','ninguno']);
const MODE_WORDS = {
  crop:'crop',recortar:'crop',recorte:'crop',recortado:'crop',cuadrado:'crop',c:'crop',
  circle:'circle',circulo:'circle',redondo:'circle',round:'circle',r:'circle',
  normal:'contain',completo:'contain',full:'contain'
};

export function parseModeArgs(args) {
  let mode = 'auto';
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
      aliases: ['help','ayuda','comandos','start','inicio'],
      description: 'Muestra esta ayuda',
      run: ({ m }) => { if (m.isGroup && !bot.isOwner(m)) return; return bot.reply(m, menuText(bot)); }
    },
    {
      name: 's',
      aliases: ['sticker','stiker','stk','st','fsticker'],
      heavy: true,
      description: 'Foto/GIF/video -> sticker',
      async run({ m, args, auto }) {
        const src = [m.media, m.quoted?.media].find(isVisual);
        if (!src) {
          if (isSound(m.media) || isSound(m.quoted?.media))
            throw new UserError('Eso es audio. Usa ' + p() + 'sa');
          return bot.reply(m, '📌 Envía una foto, GIF o vídeo con ' + p() + 's');
        }
        const { mode, rest } = parseModeArgs(args);
        await bot.react(m, '⏳'); if (bot.cpu.pending() > 0) await bot.reply(m, '⏳ Hay ' + bot.cpu.pending() + ' solicitudes antes que la tuya. Espera un momento.');if (bot.cpu.pending() >= 1) await bot.reply(m, '⏳ Hay ' + (bot.cpu.pending() + 1) + ' solicitudes en cola. Tu pedido está en espera, intenta en un momento si no quieres esperar.');
        const buffer = await bot.download(src);
        const st = await bot.cpu(() =>
          bot.media.createSticker(buffer, { mode, maxSeconds: bot.config.maxStickerSeconds, ...bot.packFor(m, rest), emojis: ['✨'] })
        );
        await bot.sendSticker(m, st.webp, st.animated);
        bot.store.bump('stickers');
        bot.events.publish('sticker.created', { chat: m.chat, animated: st.animated, auto: !!auto, source: 'whatsapp' });
        if (src.kind === 'sticker' && src.fileSha256) await bot.store.copySound(src.fileSha256, sha256b64(st.webp), st.webp);
        await bot.react(m, '✅');
        if (st.cut && !auto) await bot.reply(m, '✂️ Lo recorté al máximo permitido.');
      }
    },

    {
      name: 'sa',
      aliases: ['sonoro','stickersonoro','ssonoro','stickeraudio','audiosticker','sas','ss'],
      heavy: true,
      description: 'Sticker sonoro',
      async run({ m, args }) {
        const LEN_WORDS = ['largo','long','minuto','corto','short','todo','entero','all'];
        const long = !args.some((a) => ['corto','short'].includes(fold(a)));
        const whole = long && args.some((a) => ['todo','entero','all'].includes(fold(a)));
        const secArg = args.find((a) => /^\d{1,3}s?$/i.test(a));
        const seconds = secArg ? Math.max(3, Math.min(bot.config.soundStickerSeconds, Number.parseInt(secArg, 10))) : null;
        const { mode, rest } = parseModeArgs(args.filter((a) => !LEN_WORDS.includes(fold(a)) && a !== secArg));
        const name = rest.slice(0, 40) || null;
        const candidates = [m.media, m.quoted?.media].filter(Boolean);
        const visualMedia = candidates.find(isVisual) || null;
        const soundMedia = candidates.find(isSound) || null;
        if (!visualMedia && !soundMedia) {
          return bot.reply(m, '🔊 Sticker sonoro:\n1️⃣ Responde a un video con sonido con ' + p() + 'sa\n2️⃣ Responde a foto/GIF con ' + p() + 'sa y luego envía audio\n3️⃣ Responde a audio con ' + p() + 'sa y luego envía imagen');
        }
        await bot.react(m, '⏳');if (bot.cpu.pending() >= 1) await bot.reply(m, '⏳ Hay ' + (bot.cpu.pending() + 1) + ' solicitudes en cola. Tu pedido está en espera, intenta en un momento si no quieres esperar.');
        const visual = visualMedia ? { media: visualMedia, buffer: await bot.download(visualMedia) } : null;
        let audio = soundMedia ? { media: soundMedia, buffer: await bot.download(soundMedia) } : null;
        if (visual && !audio && visualMedia.kind === 'video' && (await bot.media.hasAudioTrack(visual.buffer)))
          audio = { media: visualMedia, buffer: visual.buffer };
        if (visual && audio) return bot.createSonoro(m, { visual, audio, name, mode, long, whole, seconds });
        const secs = bot.config.pendingTimeoutSec;
        if (visual) {
          bot.startPending(m, { need: 'audio', visual, name, mode, long, whole, seconds });
          await bot.react(m, '🎙️');
          return bot.reply(m, '🎙️ Ahora envía el audio en ' + secs + 's. Escribe ' + p() + 'cancelar para salir.');
        }
        bot.startPending(m, { need: 'visual', audio, name, mode, long, whole, seconds });
        await bot.react(m, '🖼️');
        return bot.reply(m, '🖼️ Ahora envía la foto/GIF/sticker en ' + secs + 's.');
      }
    },
    {
      name: 'cancelar',
      aliases: ['cancel','salir'],
      description: 'Cancela un sonoro a medias',
      run: ({ m }) => bot.reply(m, bot.clearPending(bot.pendingKey(m)) ? '👌 Cancelado.' : 'No tienes nada pendiente.')
    },

    {
      name: 'take',
      aliases: ['robar','wm','steal','renombrar'],
      heavy: true,
      description: 'Cambia paquete/autor de un sticker',
      async run({ m, argText }) {
        const src = [m.quoted?.media, m.media].find((x) => x?.kind === 'sticker');
        if (!src) return bot.reply(m, '📌 Responde a un sticker con ' + p() + 'take Paquete|Autor');
        await bot.react(m, '⏳');if (bot.cpu.pending() >= 1) await bot.reply(m, '⏳ Hay ' + (bot.cpu.pending() + 1) + ' solicitudes en cola. Tu pedido está en espera, intenta en un momento si no quieres esperar.');
        const buffer = await bot.download(src);
        const emojis = readStickerMetadata(buffer)?.emojis;
        let webp;
        try { webp = addStickerMetadata(buffer, { ...bot.packFor(m, argText), emojis }); }
        catch { throw new UserError('Ese sticker tiene un formato raro.'); }
        await bot.sendSticker(m, webp, isAnimatedWebp(webp));
        const kept = src.fileSha256 ? await bot.store.copySound(src.fileSha256, sha256b64(webp), webp) : null;
        await bot.react(m, '✅');
        if (kept) await bot.reply(m, '🔊 Conservé su sonido.');
      }
    },
    {
      name: 'toimg',
      aliases: ['img','imagen','tovid','tovideo','aimg'],
      heavy: true,
      description: 'Sticker -> imagen',
      async run({ m }) {
        const src = [m.quoted?.media, m.media].find((x) => x?.kind === 'sticker');
        if (!src) return bot.reply(m, '📌 Responde a un sticker con ' + p() + 'toimg');
        await bot.react(m, '⏳');if (bot.cpu.pending() >= 1) await bot.reply(m, '⏳ Hay ' + (bot.cpu.pending() + 1) + ' solicitudes en cola. Tu pedido está en espera, intenta en un momento si no quieres esperar.');
        const buffer = await bot.download(src);
        const out = await bot.cpu(() => bot.media.stickerToMedia(buffer));
        if (out.kind === 'image') await bot.send(m.chat, { image: out.buffer, mimetype: 'image/jpeg' }, bot.sendOptions(m));
        else await bot.send(m.chat, { video: out.buffer, gifPlayback: true, mimetype: 'video/mp4' }, bot.sendOptions(m));
        await bot.react(m, '✅');
      }
    },
    {
      name: 'nota',
      aliases: ['ptt','vn','tovn','voz','toaudio'],
      heavy: true,
      description: 'Audio/video -> nota de voz',
      async run({ m }) {
        const src = [m.quoted?.media, m.media].find((x) => isSound(x) || x?.kind === 'video');
        if (!src) return bot.reply(m, '📌 Responde a un audio o video con ' + p() + 'nota');
        await bot.react(m, '⏳');if (bot.cpu.pending() >= 1) await bot.reply(m, '⏳ Hay ' + (bot.cpu.pending() + 1) + ' solicitudes en cola. Tu pedido está en espera, intenta en un momento si no quieres esperar.');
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
      aliases: ['lista','sounds','listasonidos','missonidos','sonoros'],
      description: 'Lista stickers sonoros',
      async run({ m, args }) {
        const list = m.isGroup
          ? bot.store.listSounds((s) => s.chat === m.chat)
          : bot.store.listSounds((s) => bot.sameUser(m, s) || s.chat === m.chat);
        if (!list.length) return bot.reply(m, 'Aún no hay stickers sonoros. Crea uno con ' + p() + 'sa 🔊');
        const n = Number.parseInt(args[0], 10);
        if (Number.isFinite(n)) {
          const item = list[n - 1];
          if (!item) return bot.reply(m, 'No existe el n.º ' + n);
          await bot.sendSonoro(m.chat, item.sha, bot.sendOptions(m));
          return;
        }
        const lines = list.slice(0, 30).map((s, i) => (i+1) + '. ' + (s.name ? s.name : 'sin nombre') + ' · ' + s.seconds + 's');
        return bot.reply(m, '🔊 Stickers sonoros (' + list.length + ')\n' + lines.join('\n'));
      }
    },
    {
      name: 'quitarsonido',
      aliases: ['unlink','delsonido','borrarsonido','sinsonido','desvincular'],
      description: 'Quita el sonido de un sticker',
      async run({ m }) {
        const src = [m.quoted?.media, m.media].find((x) => x?.kind === 'sticker');
        if (!src?.fileSha256) return bot.reply(m, '📌 Responde a un sticker sonoro con ' + p() + 'quitarsonido');
        const entry = bot.store.sound(src.fileSha256);
        if (!entry) return bot.reply(m, 'Ese sticker no tiene sonido vinculado.');
        if (!(await bot.canManage(m, entry))) return bot.reply(m, '🔒 No tienes permiso.');
        const info = bot.sonoroInfo(src.fileSha256);
        await bot.store.removeSound(src.fileSha256);
        bot.events.publish('sonoro.deleted', { id: info.id, chat: m.chat, source: 'whatsapp' });
        return bot.reply(m, '🔇 Sonido eliminado.');
      }
    },
    {
      name: 'autoaudio',
      aliases: ['autosonido','autoplay'],
      description: 'Activa/desactiva stickers sonoros automaticos',
      async run({ m, args }) {
        const arg = fold(args[0] || '');
        const current = bot.autoPlayEnabled(m.chat);
        if (!['on','off','si','no','1','0','activar','desactivar'].includes(arg))
          return bot.reply(m, '🔊 Autoaudio: ' + (current ? 'activado' : 'desactivado') + '. Usa ' + p() + 'autoaudio on/off');
        if (m.isGroup && !(bot.isOwner(m) || (await bot.isAdmin(m))))
          return bot.reply(m, '🔒 Solo admins pueden cambiar esto.');
        const on = ['on','si','1','activar'].includes(arg);
        bot.store.setChat(m.chat, { autoplay: on });
        return bot.reply(m, on ? '🔊 Stickers sonoros activados.' : '🔇 Stickers sonoros desactivados.');
      }
    },

    {
      name: 'canal',
      aliases: ['channel','alcanal','publicar','publica'],
      ownerOnly: true,
      heavy: true,
      description: 'Publica en tu canal de WhatsApp',
      async run({ m, args }) {
        const ref = args.length === 1 ? parseChannelRef(args[0]) : null;
        if (ref) {
          const before = bot.config.channel;
          bot.setChannel(args[0]);
          let info;
          try { info = await bot.channelInfo({ fresh: true }); }
          catch (err) { bot.setChannel(before); throw err; }
          return bot.reply(m, '📢 Canal guardado: ' + (info.name || info.id));
        }
        if (args.length === 1 && REMOVE_WORDS.has(fold(args[0]))) {
          bot.setChannel('');
          return bot.reply(m, '👌 Canal quitado.');
        }
        const muted = args.some((a) => MUTE_WORDS.has(fold(a)));
        const rest = args.filter((a) => !MUTE_WORDS.has(fold(a)));
        const src = [m.quoted?.media, m.media].find(isVisual);
        if (src) {
          await bot.react(m, '⏳');
          let posted; let what = 'el sticker';
          const entry = src.kind === 'sticker' && src.fileSha256 ? bot.store.sound(src.fileSha256) : null;
          if (entry) { posted = await bot.postSonoroToChannel(src.fileSha256, { withAudio: !muted }); if (!muted) what = 'el sticker sonoro'; }
          else if (src.kind === 'sticker') { const webp = await bot.download(src); posted = await bot.postStickerToChannel(webp, isAnimatedWebp(webp)); }
          else {
            const { mode, rest: packText } = parseModeArgs(rest);
            const buffer = await bot.download(src);
            const st = await bot.cpu(() => bot.media.createSticker(buffer, { mode, maxSeconds: bot.config.maxStickerSeconds, ...bot.packFor(m, packText), emojis: ['✨'] }));
            posted = await bot.postStickerToChannel(st.webp, st.animated);
            bot.store.bump('stickers');
          }
          await bot.react(m, '✅');
          return bot.reply(m, '📢 Publiqué ' + what + ' en ' + (posted.channel.name || 'tu canal'));
        }
        const info = await bot.channelInfo({ fresh: true });
        return bot.reply(m, '📢 Canal: ' + (info.name || info.id) + '\nResponde a un sticker/foto/video con ' + p() + 'canal');
      }
    },
    {
      name: 'unirse',
      aliases: ['entrar','join','unete','grupo'],
      ownerOnly: true,
      description: 'Entra a un grupo con su link',
      async run({ m, argText }) {
        const text = argText || m.quoted?.text || '';
        const g = await bot.joinGroup(text);
        return bot.reply(m, '✅ Entré al grupo ' + (g.subject || 'sin nombre'));
      }
    },
    {
      name: 'estado',
      aliases: ['stats','status'],
      description: 'Estadisticas del bot',
      run: ({ m }) => {
        const st = bot.store.data.stats;
        const mem = process.memoryUsage().rss / 1024 / 1024;
        return bot.reply(m, '🤖 ' + bot.config.botName + '\n⏱️ Activo: ' + formatDuration(Date.now() - bot.startedAt) + '\n🖼️ Stickers: ' + st.stickers + '\n🔊 Sonoros: ' + Object.keys(bot.store.data.sounds).length + '\n⚙️ RAM: ' + mem.toFixed(0) + ' MB');
      }
    },
    {
      name: 'ping',
      aliases: ['p'],
      description: 'Comprueba que el bot responde',
      run: ({ m }) => {
        const ts = Number(m.msg.messageTimestamp || 0) * 1000;
        const lag = ts ? Math.max(0, Date.now() - ts) + ' ms' : 'ok';
        return bot.reply(m, '🏓 Pong (' + lag + ')');
      }
    },

    {
      name: 'prueba',
      aliases: ['pruebas','diagnostico','test'],
      ownerOnly: true,
      heavy: true,
      description: 'Diagnostico del bot',
      async run({ m }) {
        const src = [m.quoted?.media, m.media].find((x) => x?.kind === 'sticker');
        const sha = src?.fileSha256 && bot.store.sound(src.fileSha256) ? src.fileSha256 : null;
        if (!sha) return bot.reply(m, '📌 Responde a un sticker sonoro con ' + p() + 'prueba');
        if (!(await bot.capturedSoundSticker())) return bot.reply(m, 'Primero usa ' + p() + 'captura');
        await bot.react(m, '⏳');
        await bot.reply(m, '🧪 Prueba 1: sticker real + TU audio');
        await bot.replayCapturedSoundSticker(m.chat, { mode: 'audio', sha });
        await bot.reply(m, '🧪 Prueba 2: TU imagen + audio real');
        await bot.replayCapturedSoundSticker(m.chat, { mode: 'sticker', sha });
        await bot.react(m, '✅');
      }
    },
    {
      name: 'repetir',
      aliases: ['replay','repite'],
      ownerOnly: true,
      heavy: true,
      description: 'Reenvía el ultimo sticker capturado',
      async run({ m, args }) {
        const mode = { audio:'audio', sonido:'audio', sticker:'sticker', imagen:'sticker' }[fold(args[0] || '')] || 'igual';
        const src = [m.quoted?.media, m.media].find((x) => x?.kind === 'sticker');
        const sha = src?.fileSha256 && bot.store.sound(src.fileSha256) ? src.fileSha256 : null;
        await bot.react(m, '⏳');
        const ok = await bot.replayCapturedSoundSticker(m.chat, { mode, sha });
        if (!ok) return bot.reply(m, 'No tengo ningún sticker capturado. Usa ' + p() + 'captura');
        return bot.react(m, '✅');
      }
    },
    {
      name: 'captura',
      aliases: ['capturar','capture','debugsticker'],
      ownerOnly: true,
      description: 'Captura sticker con sonido',
      run: ({ m, args }) => {
        if (['off','parar','stop','no'].includes(fold(args[0] || ''))) {
          bot.capture.stop();
          return bot.reply(m, '👌 Captura apagada.');
        }
        bot.capture.start(m.chat);
        bot.captureReported = false;
        clearTimeout(bot.captureEndTimer);
        bot.captureEndTimer = setTimeout(() => {
          if (!bot.captureReported)
            bot.safe(() => bot.reply(m, '📡 Pasaron 3 minutos sin sticker.'));
        }, 3 * 60 * 1000);
        bot.captureEndTimer.unref?.();
        return bot.reply(m, '📡 Captura encendida. Reenvíame un sticker con sonido.');
      }
    },
    {
      name: 'chiste',
      aliases: ['joke','humor'],
      description: 'Chiste aleatorio',
      run: ({ m }) => {
        const chistes = [
          'Soy tan bueno durmiendo que puedo hacerlo con los ojos cerrados 😴',
          'Me dijeron que tenía que ser más maduro... fui y compré fruta 🍎',
          'Mi contraseña es incorrecto. Cuando me dicen que está mal, ya sé que está bien 💻',
          'Ayer perdí mi reloj en el parque... fue una pérdida de tiempo ⌚',
          'El libro de matemáticas está triste porque tiene muchos problemas 📚',
          'Qué hace una abeja en el gimnasio? Zum-ba! 🐝',
          'Qué le dice un semáforo a otro? No me mires que me estoy cambiando 🚦',
          'Por qué los pájaros vuelan al sur? Porque es muy lejos para caminar 🐦',
          'Qué le dice una iguana a su hermana gemela? Somos iguanitas 🦎',
          'Hoy me llamó un número desconocido... y lo sigue siendo 📱'
      
    {
      name: 'dl',
      aliases: ['descargar','download','yt','tiktok','ig','reel'],
      heavy: true,
      description: 'Descarga video (YT/TikTok/IG)',
      async run({ m, args }) {
        const url = args[0];
        await bot.react(m, '⏳');
        try {
          const apiUrl = 'https://api.cobalt.tools/api/json';
          const res = await fetch(apiUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
            body: JSON.stringify({ url, vCodec: 'h264', vQuality: '720', aFormat: 'mp3', isAudioOnly: false })
          });
          const data = await res.json();
          if (data.status === 'error' || data.status === 'rate-limit') throw new Error(data.text || 'Error');
          const videoUrl = data.url || (data.picker && data.picker[0]?.url);
          const vRes = await fetch(videoUrl);
          const buffer = Buffer.from(await vRes.arrayBuffer());
          await bot.send(m.chat, { video: buffer, mimetype: 'video/mp4', caption: data.originalUrl || url }, bot.sendOptions(m));
          await bot.react(m, '✅');
        } catch(err) {
          await bot.react(m, '❌');
          await bot.reply(m, '❌ No pude descargar: ' + (err.message || 'intenta con otra URL'));
        }
      }
    },
    {
      name: 'mp3',
      aliases: ['audio','descargaraudio','music','musica'],
      heavy: true,
      description: 'Descarga audio en MP3',
      async run({ m, args }) {
        const url = args[0];
        await bot.react(m, '⏳');
        try {
          const res = await fetch('https://api.cobalt.tools/api/json', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
            body: JSON.stringify({ url, aFormat: 'mp3', isAudioOnly: true })
          });
          const data = await res.json();
          if (data.status === 'error' || data.status === 'rate-limit') throw new Error(data.text || 'Error');
          const audioUrl = data.url;
          const aRes = await fetch(audioUrl);
          const buffer = Buffer.from(await aRes.arrayBuffer());
          await bot.send(m.chat, { audio: buffer, mimetype: 'audio/mpeg', ptt: false }, bot.sendOptions(m));
          await bot.react(m, '✅');
        } catch(err) {
          await bot.react(m, '❌');
          await bot.reply(m, '❌ No pude descargar: ' + (err.message || 'intenta con otra URL'));
        }
      }
    },
  ];
        return bot.reply(m, '😂 ' + chistes[Math.floor(Math.random() * chistes.length)]);
      }
    },
    {
      name: 'dado',
      aliases: ['dice','roll'],
      description: 'Tira un dado',
      run: ({ m }) => {
        const r = Math.floor(Math.random() * 6) + 1;
        const e = ['','1️⃣','2️⃣','3️⃣','4️⃣','5️⃣','6️⃣'];
        return bot.reply(m, '🎲 Tiraste el dado: ' + e[r] + ' ' + r);
      }
    },
    {
      name: '8ball',
      aliases: ['bola8','oraculo','magic'],
      description: 'La bola 8 magica responde',
      run: ({ m, args }) => {
        const pregunta = args.join(' ');
        if (!pregunta) return bot.reply(m, '📌 Uso: ' + p() + '8ball tu pregunta');
        const resp = ['✅ Sí, definitivamente.','✅ Es cierto.','✅ Sin duda alguna.','🤔 Pregunta de nuevo más tarde.','🤔 No puedo predecirlo ahora.','❌ No cuentes con ello.','❌ Mi respuesta es no.','❌ Muy dudoso.'][Math.floor(Math.random() * 8)];
        return bot.reply(m, '🎱 Bola 8\n❓ ' + pregunta + '\n\n' + resp);
      }
    },

    {
      name: 'tr',
      aliases: ['traducir','translate','traductor'],
      description: 'Traduce texto',
      async run({ m, args }) {
        const lang = args[0];
        const texto = args.slice(1).join(' ') || m.quoted?.text;
        if (!lang || !texto) return bot.reply(m, '📌 Uso: ' + p() + 'tr <idioma> <texto>\nEj: ' + p() + 'tr en Hola mundo');
        await bot.react(m, '⏳');
        try {
          const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=' + lang + '&dt=t&q=' + encodeURIComponent(texto);
          const res = await fetch(url);
          const data = await res.json();
          const traduccion = data[0].map(x => x[0]).join('');
          await bot.reply(m, '🌐 Traducción (→' + lang + '):\n' + traduccion);
          await bot.react(m, '✅');
        } catch {
          await bot.react(m, '❌');
          await bot.reply(m, '❌ No pude traducir.');
        }
      }
    },
    {
      name: 'clima',
      aliases: ['weather','tiempo'],
      description: 'Clima de una ciudad',
      async run({ m, args }) {
        const ciudad = args.join(' ');
        if (!ciudad) return bot.reply(m, '📌 Uso: ' + p() + 'clima <ciudad>');
        await bot.react(m, '⏳');
        try {
          const res = await fetch('https://wttr.in/' + encodeURIComponent(ciudad) + '?format=3&lang=es');
          const texto = await res.text();
          await bot.reply(m, '🌤️ Clima:\n' + texto);
          await bot.react(m, '✅');
        } catch {
          await bot.react(m, '❌');
          await bot.reply(m, '❌ No pude obtener el clima.');
        }
      }
    },
    {
      name: 'moneda',
      aliases: ['divisa','cambio','currency'],
      description: 'Convierte divisas',
      async run({ m, args }) {
        const [from, to, amountStr] = args;
        if (!from || !to) return bot.reply(m, '📌 Uso: ' + p() + 'moneda USD MXN 100');
        const amount = parseFloat(amountStr) || 1;
        await bot.react(m, '⏳');
        try {
          const res = await fetch('https://api.exchangerate-api.com/v4/latest/' + from.toUpperCase());
          const data = await res.json();
          const rate = data.rates[to.toUpperCase()];
          if (!rate) throw new Error('no encontrada');
          const result = (amount * rate).toFixed(2);
          await bot.reply(m, '💱 ' + amount + ' ' + from.toUpperCase() + ' = ' + result + ' ' + to.toUpperCase());
          await bot.react(m, '✅');
        } catch {
          await bot.react(m, '❌');
          await bot.reply(m, '❌ Moneda no válida.');
        }
      }
    },
    {
      name: 'info',
      aliases: ['grupoinfo','groupinfo'],
      description: 'Info del grupo',
      async run({ m }) {
        if (!m.isGroup) return bot.reply(m, '📌 Solo funciona en grupos.');
        await bot.react(m, '⏳');
        try {
          const meta = await bot.sock.groupMetadata(m.chat);
          const admins = meta.participants.filter(p => p.admin).map(p => p.id.split('@')[0]).join(', ');
          await bot.reply(m, '👥 Info del grupo\n📛 ' + meta.subject + '\n👤 Miembros: ' + meta.participants.length + '\n👑 Admins: ' + (admins || 'ninguno') + '\n📝 ' + (meta.desc || 'sin descripción'));
          await bot.react(m, '✅');
        } catch {
          await bot.react(m, '❌');
          await bot.reply(m, '❌ No pude obtener la info.');
        }
      }
    },
    {
      name: 'kick',
      aliases: ['expulsar','echar','remove'],
      description: 'Expulsa usuario del grupo',
      async run({ m }) {
        if (!m.isGroup) return bot.reply(m, '📌 Solo en grupos.');
        if (!(await bot.isAdmin(m))) return bot.reply(m, '🔒 Solo admins.');
        const target = m.quoted?.sender || m.mentions?.[0];
        if (!target) return bot.reply(m, '📌 Responde al mensaje del usuario.');
        try {
          await bot.sock.groupParticipantsUpdate(m.chat, [target], 'remove');
          await bot.reply(m, '✅ Usuario expulsado.');
        } catch { await bot.reply(m, '❌ No pude expulsar.'); }
      }
    },
    {
      name: 'add',
      aliases: ['agregar','añadir','invite'],
      description: 'Agrega usuario al grupo',
      async run({ m, args }) {
        if (!m.isGroup) return bot.reply(m, '📌 Solo en grupos.');
        if (!(await bot.isAdmin(m))) return bot.reply(m, '🔒 Solo admins.');
        const numero = args[0]?.replace(/\D/g, '');
        if (!numero) return bot.reply(m, '📌 Uso: ' + p() + 'add 521234567890');
        try {
          await bot.sock.groupParticipantsUpdate(m.chat, [numero + '@s.whatsapp.net'], 'add');
          await bot.reply(m, '✅ Usuario agregado.');
        } catch { await bot.reply(m, '❌ No pude agregar.'); }
      }
    },
    {
      name: 'link',
      aliases: ['enlace','invitar','invitacion'],
      description: 'Link del grupo',
      async run({ m }) {
        if (!m.isGroup) return bot.reply(m, '📌 Solo en grupos.');
        if (!(await bot.isAdmin(m))) return bot.reply(m, '🔒 Solo admins.');
        try {
          const code = await bot.sock.groupInviteCode(m.chat);
          await bot.reply(m, '🔗 Link del grupo:\nhttps://chat.whatsapp.com/' + code);
        } catch { await bot.reply(m, '❌ No pude obtener el link.'); }
      }
    },
    {
      name: 'silenciar',
      aliases: ['cerrar','lock','close'],
      description: 'Silencia el grupo',
      async run({ m }) {
        if (!m.isGroup) return bot.reply(m, '📌 Solo en grupos.');
        if (!(await bot.isAdmin(m))) return bot.reply(m, '🔒 Solo admins.');
        try {
          await bot.sock.groupSettingUpdate(m.chat, 'announcement');
          await bot.reply(m, '🔇 Grupo silenciado.');
        } catch { await bot.reply(m, '❌ No pude silenciar.'); }
      }
    },
    {
      name: 'abrir',
      aliases: ['open','unlock','desbloquear'],
      description: 'Abre el grupo para todos',
      async run({ m }) {
        if (!m.isGroup) return bot.reply(m, '📌 Solo en grupos.');
        if (!(await bot.isAdmin(m))) return bot.reply(m, '🔒 Solo admins.');
        try {
          await bot.sock.groupSettingUpdate(m.chat, 'not_announcement');
          await bot.reply(m, '🔓 Grupo abierto.');
        } catch { await bot.reply(m, '❌ No pude abrir el grupo.'); }
      }
    },

    {
      name: 'activar',
      aliases: ['activate','encender'],
      ownerOnly: true,
      description: 'Activa el bot en este grupo',
      run({ m }) {
        if (!m.isGroup) return bot.reply(m, 'Solo funciona en grupos.');
        bot.store.setChat(m.chat, { activado: true, conocido: true });bot.sock.groupMetadata(m.chat).then(meta => bot.store.setChat(m.chat, { name: meta.subject })).catch(() => {});
        return bot.reply(m, 'Bot activado en este grupo.');
      }
    },
    {
      name: 'desactivar',
      aliases: ['deactivate','apagar'],
      ownerOnly: true,
      description: 'Desactiva el bot en este grupo',
      run({ m }) {
        if (!m.isGroup) return bot.reply(m, 'Solo funciona en grupos.');
        bot.store.setChat(m.chat, { activado: false });
        return bot.reply(m, 'Bot desactivado en este grupo.');
      }
    },
    {
      name: 'grupos',
      aliases: ['gruposactivos','listgrupos'],
      ownerOnly: true,
      description: 'Lista grupos activos',
      run({ m }) {
        const chats = bot.store.data.chats || {};
        const activos = Object.entries(chats).filter(([, v]) => v.activado).map(([jid]) => jid.replace('@g.us',''));
        const inactivos = Object.entries(chats).filter(([, v]) => v.conocido && !v.activado).map(([jid]) => jid.replace('@g.us',''));
        let texto = '';
        if (activos.length) texto += 'Activos:\n' + activos.map(j => '• ' + j).join('\n') + '\n\n';
        if (inactivos.length) texto += 'Desactivados:\n' + inactivos.map(j => '• ' + j).join('\n');
        if (!texto) return bot.reply(m, 'No hay grupos registrados.');
        return bot.reply(m, texto.trim());
      }
    },
  ];
}

export function menuText(bot) {
  const p = bot.prefix;
  return [
    '🎨 *' + bot.config.botName + '*',
    '',
    '*🖼️ Stickers*',
    '• *' + p + 's* — foto/GIF/video → sticker (' + p + 's circulo · ' + p + 's Pack|Autor)',
    '• *' + p + 'take Pack|Autor* — cambia paquete/autor',
    '• *' + p + 'toimg* — sticker → imagen/video',
    '',
    '*🔊 Stickers con sonido*',
    '• *' + p + 'sa* — sticker sonoro (video con audio)',
    '• *' + p + 'sonidos* — lista de stickers sonoros',
    '• *' + p + 'quitarsonido* — quita el audio de un sticker',
    '• *' + p + 'autoaudio on/off* — stickers suenan solos',
    '• *' + p + 'cancelar* — cancela un sonoro a medias',
    '',
    '*📥 Descargas*',
    '• *' + p + 'dl <url>* — descarga video (YT/TikTok/IG/Twitter)',
    '• *' + p + 'mp3 <url>* — descarga audio en mp3',
    '',
    '*🌐 Utilidades*',
    '• *' + p + 'tr <idioma> <texto>* — traduce (' + p + 'tr en Hola)',
    '• *' + p + 'clima <ciudad>* — clima actual',
    '• *' + p + 'moneda USD MXN 100* — convierte divisas',
    '• *' + p + 'info* — info del grupo',
    '',
    '*🎮 Entretenimiento*',
    '• *' + p + 'chiste* — chiste aleatorio',
    '• *' + p + 'dado* — tira un dado 🎲',
    '• *' + p + '8ball pregunta* — bola 8 magica 🎱',
    '',
    '*👥 Grupos* (solo admins)',
    '• *' + p + 'kick* — expulsa usuario',
    '• *' + p + 'add numero* — agrega usuario',
    '• *' + p + 'link* — link de invitacion',
    '• *' + p + 'silenciar* / *' + p + 'abrir* — silencia o abre',
    '',
    '*📢 Canal* (solo dueño)',
    '• *' + p + 'activar* — activa el bot en este grupo','• *' + p + 'desactivar* — desactiva el bot en este grupo','• *' + p + 'grupos* — lista grupos activos','• *' + p + 'canal* — publica en tu canal',
    '',
    '💡 Guarda stickers sonoros en ⭐ favoritos: suenan en cualquier chat.',
    bot.config.autoStickerPrivate ? '💡 Por privado, cualquier foto/video se vuelve sticker.' : ''
  ].filter((l, i, arr) => !(l === '' && arr[i-1] === '') && !(l === '' && i === arr.length-1)).join('\n').trim();
}
