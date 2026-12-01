# keys

The server's secret key (spec, section Cryptography and keys; SIMPLIFY-1a). There is **one** secret key, 32 random bytes, given to the server by its environment (`OSFPM_SECRET_KEY`, or `OSFPM_SECRET_KEY_FILE` for a Docker secret) and kept nowhere else. It encrypts a secret that has to be read back, such as an authenticator-app secret. Only the built-in `node:crypto` is used; nothing here is a primitive of our own, and there is no new dependency. Earlier versions kept a key directory (an identity key pair and a ring of data key files); both are gone, with the admin commands that managed them.

**Entry points**

- `data-keys.ts`: `DataKeyRing`, built from `{ current, previous? }`: the current key seals everything new, and either key opens what it sealed. `encrypt(plaintext, aad)`, `decrypt(sealed, aad)` and `isSealedWithCurrentKey(sealed)` (reads the key id in the text and opens nothing). `keyIdOf(key)` and `KEY_ID_LABEL` make a key's id. `isEncryptedValue(value)` and `ENCRYPTED_PREFIX` (`v1.`) tell a sealed value from a plain one. `SECRET_KEY_BYTES` is 32.
- `errors.ts`: `DecryptionError` (a sealed value could not be opened, with no detail).
- `test-support.ts`: `testSecretKey(label)` (a fixed, invented key per label), `TEST_SECRET_KEY`, `TEST_SECRET_KEY_BASE64`, `testDataKeys({ current?, previous? })` and `TEST_DATA_KEYS`, the ring every test app holds. Only tests import it.

The ring is **built by the API's `loadConfig`** (`packages/api/src/config.ts`), which reads, checks and clears the variables, and passed to the services that need it as `dataKeys`; nothing reads a global and nothing here reads a file. The start-up step that applies it to the database is `resealAtStartup`, in `src/auth/reseal-at-startup.ts`.

**The key id.** A key's id is the first 16 hex characters of SHA-256 over `KEY_ID_LABEL` (`osfpm/secret-key-id/v1`) and the key's bytes. It is worked out from the key, never stored, so it cannot drift from the key it names. The label is there so that the id is not the plain hash of the key: a hash of the same bytes made for another purpose is not a key id, and a later change of the format changes the label. **The label is part of the sealed format**: changing it changes every key id, and every sealed value stops opening.

**How a value is sealed.** `v1.<key id>.<nonce>.<ciphertext and tag>`, base64url parts, AES-256-GCM, a fresh 12-byte nonce each time. The additional authenticated data names the row the value belongs to (`totp_credential:<user id>`), so a value copied to another row does not open. The key id in the text is how the current or the previous key is found, which is what a rotation relies on: set the new key, move the old one to `OSFPM_SECRET_KEY_PREVIOUS`, start once (start-up re-seals), then remove the previous key. A value sealed under an older key id (a UUID, from the key directory of earlier versions) names no key and does not open; only development databases have any.

**Rules you must not break**

- The secret key comes only from `OSFPM_SECRET_KEY` or `OSFPM_SECRET_KEY_FILE` (and their `_PREVIOUS` forms). It is never in the repository, the database, a file the server writes, a log, an error or an event (CLAUDE.md, Data rules). `loadConfig` deletes the four variables from the environment it was given.
- A sealed value that cannot be opened is a value with no valid secret: callers answer as for a wrong code, and the trail says why with a fixed reason and no value.
- Keys are held in private fields of `DataKeyRing`, so printing one or turning it into JSON shows the id of the current key at most. The ring copies the buffers it is given.
- The previous key is never the current key (`DataKeyRing` and `loadConfig` both refuse it).

**Not here:** reading the environment (the API's `loadConfig`), the start-up re-seal (`src/auth/reseal-at-startup.ts`), signing documents or requests, end-to-end encryption, and the encryption of anything but authenticator secrets (the reserved `key_id` columns are left alone).

**Tests:** `pnpm test packages/core/src/keys` runs `data-keys.test.ts` (the sealed format, the nonce, the additional data, tampering, an unknown key id, the derived key id, the current and the previous key, no detail in an error, no key in JSON). The configuration is tested in `packages/api/src/config-secret-key.test.ts` and the start-up step in `src/auth/reseal-at-startup.test.ts` and `packages/api/src/secret-key-startup.test.ts`.
