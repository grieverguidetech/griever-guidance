import { describe, expect, it } from 'vitest';
import { gtmTag } from './analytics';

describe('gtmTag', () => {
  it('returns the id, script src and noscript src for a valid container id', () => {
    expect(gtmTag('GTM-ABC123')).toEqual({
      id: 'GTM-ABC123',
      src: 'https://www.googletagmanager.com/gtm.js?id=GTM-ABC123',
      noscriptSrc: 'https://www.googletagmanager.com/ns.html?id=GTM-ABC123',
    });
  });

  it('accepts the shortest and longest ids', () => {
    expect(gtmTag('GTM-ABCD')?.id).toBe('GTM-ABCD');
    expect(gtmTag(`GTM-${'A1'.repeat(6)}`)?.id).toBe(`GTM-${'A1'.repeat(6)}`);
  });

  it('trims surrounding whitespace', () => {
    expect(gtmTag('  GTM-ABC123  ')?.id).toBe('GTM-ABC123');
  });

  it('returns null when the value is missing or empty', () => {
    expect(gtmTag(undefined)).toBeNull();
    expect(gtmTag('')).toBeNull();
    expect(gtmTag('   ')).toBeNull();
  });

  it.each([
    'GTM-',
    'GTM-ABC',
    `GTM-${'A'.repeat(13)}`,
    'ABC123',
    'G-ABC123XYZ9',
    'gtm-abc123',
    'GTM-abc123',
    'GTM-ABC 123',
    'GTM-ABC-123',
    'GTM-ABC"><script>',
    'GTM-ABC123"></script><script>alert(1)</script>',
    "GTM-A'B1",
  ])('returns null for the invalid value %s', (value) => {
    expect(gtmTag(value)).toBeNull();
  });
});
