import { describe, expect, it } from 'vitest';
import { PASSWORD_ALPHABET, generatePassword } from './password.ts';

describe('generatePassword', () => {
  it('makes 20 characters from the unambiguous alphabet, different every time', () => {
    const a = generatePassword();
    const b = generatePassword();
    expect(a).toHaveLength(20);
    expect([...a].every((c) => PASSWORD_ALPHABET.includes(c))).toBe(true);
    expect(a).not.toBe(b);
  });
  it('rejects bytes that would bias the choice', () => {
    // 255 is above the largest multiple of the alphabet size: skipped, never mapped.
    const bytes = [255, 0, 255, 1];
    let i = 0;
    const random = (buf: Uint8Array) => buf.map(() => bytes[i++ % bytes.length] as number);
    expect(generatePassword(4, random)).toBe(`${PASSWORD_ALPHABET[0]}${PASSWORD_ALPHABET[1]}`.repeat(2));
  });
});
