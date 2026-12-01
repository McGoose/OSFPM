/**
 * A sealed value could not be opened: it is not in the sealed form, it was made
 * with a key this server does not hold, it was changed, or it was made for
 * other additional data. It says nothing more, because a message that told these
 * apart would tell an attacker how far a forgery got, and the message never
 * holds the value or a key id. Callers treat it as "no valid secret".
 */
export class DecryptionError extends Error {
  constructor() {
    super('The sealed value could not be opened');
    this.name = 'DecryptionError';
  }
}
