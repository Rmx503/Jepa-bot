const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };
const COLORS = { debug: '\x1b[90m', info: '\x1b[36m', warn: '\x1b[33m', error: '\x1b[31m' };

export function createLogger(level = 'info') {
  const min = LEVELS[level] ?? LEVELS.info;
  const tty = process.stdout.isTTY;
  const log = (lvl, ...args) => {
    if (LEVELS[lvl] < min) return;
    const time = new Date().toLocaleTimeString('es', { hour12: false });
    const tag = tty ? `${COLORS[lvl]}${lvl.toUpperCase().padEnd(5)}\x1b[0m` : lvl.toUpperCase().padEnd(5);
    (lvl === 'error' || lvl === 'warn' ? console.error : console.log)(`[${time}] ${tag}`, ...args);
  };
  return {
    debug: (...a) => log('debug', ...a),
    info: (...a) => log('info', ...a),
    warn: (...a) => log('warn', ...a),
    error: (...a) => log('error', ...a)
  };
}
