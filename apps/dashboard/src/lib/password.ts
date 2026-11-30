/** A temporary password made in the browser for an admin to hand over: strong, unambiguous to read out or type. */

/** No 0/O, 1/l/I: the person may have to type it from a chat message. */
export const PASSWORD_ALPHABET = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // gitleaks:allow (an alphabet, not a secret)

/** `length` characters chosen uniformly with crypto.getRandomValues (rejection sampling: no modulo bias). */
export function generatePassword(
  length = 20,
  random: (bytes: Uint8Array) => Uint8Array = (bytes) => crypto.getRandomValues(bytes),
): string {
  const n = PASSWORD_ALPHABET.length;
  const limit = 256 - (256 % n);
  let out = '';
  while (out.length < length) {
    for (const byte of random(new Uint8Array(length * 2))) {
      if (byte >= limit) continue;
      out += PASSWORD_ALPHABET[byte % n];
      if (out.length === length) break;
    }
  }
  return out;
}
