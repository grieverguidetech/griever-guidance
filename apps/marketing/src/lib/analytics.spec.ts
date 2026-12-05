import { describe, expect, it } from 'vitest';
import { analyticsTag } from './analytics';

describe('analyticsTag', () => {
  it('returns the id and script src for a valid GA4 id', () => {
    expect(analyticsTag('G-ABC123XYZ9')).toEqual({
      id: 'G-ABC123XYZ9',
      src: 'https://www.googletagmanager.com/gtag/js?id=G-ABC123XYZ9',
    });
  });

  it('trims surrounding whitespace', () => {
    expect(analyticsTag('  G-ABC123  ')?.id).toBe('G-ABC123');
  });

  it('returns null when the value is missing or empty', () => {
    expect(analyticsTag(undefined)).toBeNull();
    expect(analyticsTag('')).toBeNull();
    expect(analyticsTag('   ')).toBeNull();
  });

  it.each([
    'G-',
    'G-ABC',
    `G-${'A'.repeat(21)}`,
    'ABC123',
    'UA-12345-1',
    'g-abc123',
    'G-ABC 123',
    'G-ABC-123',
    'G-ABC123"></script><script>alert(1)</script>',
    "G-A'B",
  ])('returns null for the invalid value %s', (value) => {
    expect(analyticsTag(value)).toBeNull();
  });
});
