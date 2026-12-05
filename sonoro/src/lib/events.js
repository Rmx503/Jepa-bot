/** Bus de eventos interno: lo usan los avisos (webhooks) y el canal en vivo (SSE) de la API. */
import { EventEmitter } from 'node:events';

export class EventBus extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(100);
    this.seq = 0;
    this.recent = [];
  }

  /** Publica un evento { id, type, at, data }. Nunca lanza errores. */
  publish(type, data = {}) {
    const evt = { id: ++this.seq, type, at: new Date().toISOString(), data };
    this.recent.push(evt);
    if (this.recent.length > 50) this.recent.shift();
    try {
      this.emit('event', evt);
    } catch {
      /* un oyente con fallos no debe tumbar el bot */
    }
    return evt;
  }
}
