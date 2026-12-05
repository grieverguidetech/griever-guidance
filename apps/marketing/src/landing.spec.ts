import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('./pages/index.astro', import.meta.url), 'utf8');
const css = readFileSync(new URL('./styles/page.css', import.meta.url), 'utf8');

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

  it('makes no family-sharing or invite claim', () => {
    expect(copy).not.toMatch(/\b(share|sharing|invite)\b/i);
  });

  it('has no store links', () => {
    expect(source).not.toContain('apps.apple.com');
    expect(source).not.toContain('play.google.com');
  });

  it('marks the iPhone app as coming soon', () => {
    expect(template).toMatch(/iPhone app, coming soon/);
  });
});

describe('landing page links', () => {
  it('links to sign-up and sign-in on the web app', () => {
    expect(source).toContain("new URL('sign-up'");
    expect(source).toContain("new URL('sign-in'");
    expect(template).toContain('href={signUp}');
    expect(template).toContain('href={signIn}');
  });

  it('has Sign up and Sign in link text', () => {
    // Sign up: header, banner and closing. Sign in: header and footer.
    expect(template.match(/href=\{signUp\}[^>]*>Sign up</g)).toHaveLength(3);
    expect(template.match(/href=\{signIn\}[^>]*>Sign in</g)).toHaveLength(2);
  });

  it('has one h1 and the how-it-works anchor', () => {
    expect(template.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(template).toContain('id="how-it-works"');
    expect(template).toContain('href="#how-it-works"');
  });
});

describe('button styles', () => {
  it('keeps the .button rule with a 44px touch target and a focus style', () => {
    const rule = css.match(/\.button\s*\{[^}]*\}/)?.[0] ?? '';
    expect(rule).toContain('min-height: 44px');
    expect(css).toMatch(/\.button:focus-visible/);
  });
});

describe('analytics tag', () => {
  it('builds the Google URL only in lib/analytics.ts', () => {
    expect(source).not.toContain('googletagmanager');
  });

  it('renders the script tag only inside the analytics guard', () => {
    const guard = source.indexOf('analytics && (');
    const tag = source.indexOf('<script is:inline async src={analytics.src}');
    expect(guard).toBeGreaterThan(-1);
    expect(tag).toBeGreaterThan(guard);
    expect(source.indexOf('<script is:inline async src=')).toBe(tag);
  });
});
