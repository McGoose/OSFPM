/**
 * Which characters an address or a name may not hold (SEC-01a, HTTP-7). A NUL
 * cannot be stored at all (PostgreSQL refuses it, which was a 500 at sign-in), a
 * line break or another control character has no place in either, and the
 * bidirectional controls can make a name read as another. Other format characters
 * stay: an emoji is often made with a zero-width joiner. No import, so the schemas
 * of the routes and the services can both use it.
 */

/** Any control character (`\p{Cc}`): C0, DEL and C1. */
const CONTROL_CHARACTER = /\p{Cc}/u;

/** U+202A to U+202E (embeddings and overrides) and U+2066 to U+2069 (isolates). Direction marks are not here. */
const BIDI_CONTROL_RANGES = [
  [0x202a, 0x202e],
  [0x2066, 0x2069],
] as const;

/** True when `value` holds a control character. Anyone may call it; it reads nothing. */
export function hasControlCharacter(value: string): boolean {
  return CONTROL_CHARACTER.test(value);
}

/**
 * True when `name`, a person's display name or an organisation's name, holds no
 * control character and no bidirectional control (U+202A to U+202E, U+2066 to
 * U+2069). It does not look at the length or at white space, which the caller
 * checks. Anyone may call it; it reads nothing.
 */
export function isAllowedName(name: string): boolean {
  if (hasControlCharacter(name)) return false;
  for (const character of name) {
    const code = character.codePointAt(0)!;
    if (BIDI_CONTROL_RANGES.some(([from, to]) => code >= from && code <= to)) {
      return false;
    }
  }
  return true;
}
