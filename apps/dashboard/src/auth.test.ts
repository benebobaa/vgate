import { describe, expect, it } from 'vitest';
import { safeReturnTo } from './auth.tsx';

describe('safeReturnTo (the server rule)', () => {
  it('keeps an in-app path with its query', () => {
    expect(safeReturnTo('/p/toko-kopi/runs?outcome=failed')).toBe('/p/toko-kopi/runs?outcome=failed');
  });
  it('refuses anything that could leave the origin or confuse a parser', () => {
    for (const bad of [
      null,
      '',
      'https://evil.example',
      '//evil.example',
      '/\\evil.example',
      '/a\\b',
      'p/x',
      '/a\nb',
      '/a\u0000',
      '/a\u007f',
      `/${'a'.repeat(1001)}`,
    ])
      expect(safeReturnTo(bad), JSON.stringify(bad)).toBe('/');
  });
  it('never returns to the sign-in or setup page', () => {
    expect(safeReturnTo('/login?returnTo=/x')).toBe('/');
    expect(safeReturnTo('/setup')).toBe('/');
    expect(safeReturnTo('/loginx')).toBe('/loginx');
  });
});
