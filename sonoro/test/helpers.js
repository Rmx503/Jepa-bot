import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runFfmpeg } from '../src/lib/ffmpeg.js';

/** Genera medios de prueba con ffmpeg (no se incluyen binarios en el repo). */
export async function makeFixtures() {
  const dir = await mkdtemp(path.join(tmpdir(), 'sabot-fx-'));
  const out = (n) => path.join(dir, n);
  const ff = (args) => runFfmpeg(['-loglevel', 'error', '-y', ...args]);
  await ff(['-f', 'lavfi', '-i', 'testsrc2=s=800x600:d=1', '-frames:v', '1', out('photo.jpg')]);
  await ff(['-f', 'lavfi', '-i', 'nullsrc=s=1200x900,geq=random(1)*255:128:128', '-frames:v', '1', out('noise.png')]);
  await ff(['-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=25:d=12', '-f', 'lavfi', '-i', 'sine=f=440:d=12', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', out('long_video.mp4')]);
  await ff(['-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=15:d=2', '-f', 'lavfi', '-i', 'sine=f=550:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', out('clip.mp4')]);
  await ff(['-f', 'lavfi', '-i', 'color=c=red:s=320x240:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', out('silent.mp4')]);
  await ff(['-f', 'lavfi', '-i', 'testsrc=s=200x150:r=10:d=2', '-vf', 'split[a][b];[a]palettegen[p];[b][p]paletteuse', out('anim.gif')]);
  await ff(['-f', 'lavfi', '-i', 'sine=f=300:d=3', '-c:a', 'libopus', out('voice.ogg')]);
  await ff(['-f', 'lavfi', '-i', 'sine=f=200:d=40', '-c:a', 'libmp3lame', out('song.mp3')]);
  const files = {};
  for (const name of ['photo.jpg', 'noise.png', 'long_video.mp4', 'clip.mp4', 'silent.mp4', 'anim.gif', 'voice.ogg', 'song.mp3']) {
    files[name] = await readFile(out(name));
  }
  return { dir, files, cleanup: () => rm(dir, { recursive: true, force: true }) };
}
