/** Error cuyo mensaje se puede mostrar tal cual al usuario de WhatsApp. */
export class UserError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UserError';
  }
}
