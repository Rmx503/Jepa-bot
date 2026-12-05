import { spawn } from 'node:child_process';

let ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg';

export function setFfmpegPath(p) {
  if (p) ffmpegPath = p;
}

export function getFfmpegPath() {
  return ffmpegPath;
}

export class FfmpegError extends Error {
  constructor(message, stderr = '') {
    super(message);
    this.stderr = stderr;
  }
}

/**
 * Ejecuta ffmpeg. Devuelve { code, stdout (Buffer), stderr (string) }.
 * Con `allowFail` no lanza error cuando el código de salida es distinto de 0
 * (útil para sondear un archivo con `ffmpeg -i`).
 */
export function runFfmpeg(args, { timeoutMs = 180_000, allowFail = false, maxStdout = 64 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(ffmpegPath, ['-hide_banner', '-nostdin', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      reject(new FfmpegError(`No se pudo ejecutar ffmpeg (${ffmpegPath}): ${err.message}`));
      return;
    }
    const out = [];
    let outLen = 0;
    let stderr = '';
    let killedForSize = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);

    child.stdout.on('data', (d) => {
      outLen += d.length;
      if (outLen > maxStdout) {
        killedForSize = true;
        child.kill('SIGKILL');
        return;
      }
      out.push(d);
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
      if (stderr.length > 64 * 1024) stderr = stderr.slice(-32 * 1024);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      const hint = err.code === 'ENOENT' ? ' ¿Está ffmpeg instalado y en el PATH? (o define FFMPEG_PATH)' : '';
      reject(new FfmpegError(`No se pudo ejecutar ffmpeg: ${err.message}.${hint}`));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out);
      if (killedForSize) return reject(new FfmpegError('La salida de ffmpeg excede el tamaño permitido', stderr));
      if (signal) return reject(new FfmpegError(`ffmpeg terminado por señal ${signal} (¿tiempo agotado?)`, stderr));
      if (code !== 0 && !allowFail) {
        const tail = stderr.trim().split('\n').slice(-4).join(' | ');
        return reject(new FfmpegError(`ffmpeg falló (código ${code}): ${tail}`, stderr));
      }
      resolve({ code, stdout, stderr });
    });
  });
}

/** Lee duración y streams de un archivo sin necesitar ffprobe. */
export async function probe(file) {
  const { stderr } = await runFfmpeg(['-i', file], { allowFail: true, timeoutMs: 30_000 });
  const dur = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  const duration = dur ? Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3]) : null;
  const hasAudio = /Stream #\d+:\d+(?:\[[^\]]*\])?(?:\([^)]*\))?: Audio:/.test(stderr);
  const hasVideo = /Stream #\d+:\d+(?:\[[^\]]*\])?(?:\([^)]*\))?: Video:/.test(stderr);
  const invalid = /Invalid data found|could not find codec|No such file/i.test(stderr) && !hasAudio && !hasVideo;
  return { duration, hasAudio, hasVideo, invalid };
}

/** Comprueba que ffmpeg exista y tenga los codificadores necesarios. */
export async function checkFfmpeg() {
  try {
    const { stdout, stderr } = await runFfmpeg(['-encoders'], { timeoutMs: 20_000 });
    const text = stdout.toString() + stderr;
    const required = ['libwebp', 'libopus', 'libx264'];
    const missing = required.filter((enc) => !new RegExp(`\\s${enc}\\s`).test(text));
    return { ok: missing.length === 0, missing, animatedEncoder: /\slibwebp_anim\s/.test(text) ? 'libwebp_anim' : 'libwebp' };
  } catch (err) {
    return { ok: false, missing: ['ffmpeg'], error: err.message };
  }
}
