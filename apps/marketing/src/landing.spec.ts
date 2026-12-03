import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('./pages/index.astro', import.meta.url), 'utf8');

// The template is everything after the frontmatter, without HTML comments and the doctype.
const template = source
  .replace(/^---[\s\S]*?\n---/, '')
  .replace(/<!--[\s\S]*?-->/g, '')
  .replace(/<!doctype[^>]*>/gi, '');
// Copy also lives in frontmatter strings, so check both parts for banned words.
const copy = `${source.replace(/^---([\s\S]*?)\n---[\s\S]*$/, '$1')}\n${template}`;

describe('landing page copy (C7)', () => {
  it('has no exclamation points in visible copy', () => {
    expect(copy).not.toContain('!');
  });

  it('never says "Download" or "free"', () => {
    expect(copy).not.toMatch(/\bdownload\b/i);
    expect(copy).not.toMatch(/\bfree\b/i);
  });
});

describe('landing page links', () => {
  it('links to sign-up and sign-in on the web app', () => {
    expect(source).toContain("new URL('sign-up'");
    expect(source).toContain("new URL('sign-in'");
    expect(template).toContain('href={signUp}');
    expect(template).toContain('href={signIn}');
  });

  it('has one h1 and the how-it-works anchor', () => {
    expect(template.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(template).toContain('id="how-it-works"');
    expect(template).toContain('href="#how-it-works"');
  });
});
