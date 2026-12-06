import AxeBuilder from '@axe-core/playwright';
import { expect, test } from './fixtures';
import type { Page } from '@playwright/test';

/**
 * The web editor, flag on (#396). Runs only through playwright.cms.config.ts, against a build made
 * with VITE_FEATURE_CMS=true. Desktop Chrome only (#431).
 */
const WCAG = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

async function violations(page: Page, { contrastOnly = false } = {}) {
  const builder = new AxeBuilder({ page });
  if (contrastOnly) {
    builder.withRules(['color-contrast']);
  } else {
    builder.withTags(WCAG).disableRules(['color-contrast']);
  }
  if (contrastOnly) {
    // Measure settled colours: the swirl drift and entrance fades would be read mid-motion.
    await page.emulateMedia({ reducedMotion: 'reduce' });
  }
  const { violations } = await builder.analyze();
  return violations.map(
    (v) => `${v.id} (${v.impact}): ${v.nodes.length} node(s) [${v.nodes.map((n) => n.target.join(' ')).join(', ')}] — ${v.help}`,
  );
}

function nav(page: Page) {
  return page.getByRole('navigation');
}

/** Every item in the nav has a URL, so every item is a link (#849, #850). */
async function openSection(page: Page, name: string, heading: string) {
  await nav(page).getByRole('link', { name: new RegExp(`^${name}`) }).click();
  await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
}

/** With the editor on and nobody saved, loading the app opens the Overview (#603); starting a person opens The person. Auth is off in this build. */
async function startPerson(page: Page) {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible();
  await page.getByRole('button', { name: "Start with someone I've lost" }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'The person' })).toBeVisible();
}

const screens: Record<string, (page: Page) => Promise<void>> = {
  Overview: async (page) => {
    await startPerson(page);
    await page.getByLabel('Their name').fill('Margaret Hayes');
    await openSection(page, 'Overview', 'Overview');
  },
  Service: async (page) => {
    await startPerson(page);
    await openSection(page, 'Service', 'Service');
  },
  'Service, all groups open': async (page) => {
    await startPerson(page);
    await openSection(page, 'Service', 'Service');
    for (const add of ['Add visitation or calling hours', 'Add burial', 'Add reception']) {
      await page.getByRole('button', { name: add }).click();
    }
  },
  'Service, changing the words': async (page) => {
    await startPerson(page);
    await openSection(page, 'Service', 'Service');
    await page.getByRole('button', { name: 'Change the words', exact: true }).click();
    await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toBeFocused();
  },
  Announcement: async (page) => {
    await startPerson(page);
    await page.getByLabel('Their name').fill('Margaret Hayes');
    await openSection(page, 'Announcement', 'Announcement');
  },
  Obituary: async (page) => {
    await startPerson(page);
    await page.getByLabel('Their name').fill('Margaret Hayes');
    await openSection(page, 'Obituary', 'Obituary');
  },
  'Thank-yous': async (page) => {
    await startPerson(page);
    await page.getByLabel('Their name').fill('Margaret Hayes');
    await openSection(page, 'Thank-yous', 'Thank-yous');
  },
  'The person': async (page) => {
    await startPerson(page);
  },
  // Auth is off in this build, so this is the settings body (no "Remove everything" control since #567); the profile body is covered by the app specs.
  'Your account': async (page) => {
    await startPerson(page);
    await page.getByLabel('Their name').fill('Margaret Hayes');
    await openSection(page, 'Your account', 'Account');
    await expect(page.getByRole('button', { name: 'Remove everything from this device' })).toHaveCount(0);
    await expect(page.getByRole('heading', { level: 2, name: 'Help and support' })).toBeVisible();
  },
  "Who you've lost": async (page) => {
    await startPerson(page);
    await page.getByLabel('Their name').fill('Margaret Hayes');
    await openSection(page, "Who you've lost", "Who you've lost");
    await expect(page.getByRole('heading', { name: "Who you're writing about" })).toHaveCount(0);
  },
};

for (const [name, open] of Object.entries(screens)) {
  test(`${name}: no WCAG A/AA violations (contrast checked separately)`, async ({ page }) => {
    await open(page);
    expect(await violations(page)).toEqual([]);
  });

  test(`${name}: text meets AA contrast`, async ({ page }) => {
    await open(page);
    expect(await violations(page, { contrastOnly: true })).toEqual([]);
  });
}

test('the editor is on: no path or send flow', async ({ page }) => {
  await startPerson(page);
  await expect(page.getByRole('heading', { name: 'One thing at a time.' })).toHaveCount(0);
  await expect(page.locator('a[href^="sms:"]')).toHaveCount(0);
});

test('a typed name reaches the Overview, and "Private burial" keeps the Burial group', async ({ page }) => {
  await startPerson(page);

  await page.getByLabel('Their name').fill('Margaret Hayes');
  await openSection(page, 'Overview', 'Overview');
  // The nav has no name line; the name shows on the Overview's The person card.
  await expect(page.getByText('Margaret Hayes', { exact: true }).first()).toBeVisible();

  // The nav has no The person link: the Overview card opens it.
  await page.getByRole('main').getByRole('button', { name: /^The person/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'The person' })).toBeVisible();
  await expect(page.getByLabel('Their name')).toHaveValue('Margaret Hayes');

  await openSection(page, 'Service', 'Service');
  await page.getByRole('button', { name: 'Add burial' }).click();
  const burial = page.getByRole('group', { name: 'Burial', exact: true });
  const privateBurial = burial.getByRole('checkbox', { name: 'Private burial, family only' });
  await expect(burial.getByLabel(/Cemetery/)).toBeVisible();

  await privateBurial.check();
  await expect(privateBurial).toBeChecked();
  // The group and its checkbox stay; only the date, time and place fields go.
  await expect(burial).toBeVisible();
  await expect(burial.getByLabel(/Cemetery/)).toHaveCount(0);

  // The choice is saved as you go. A reload keeps the page (#849): Service has its own address.
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Service' })).toBeVisible();
  await expect(
    page.getByRole('group', { name: 'Burial', exact: true }).getByRole('checkbox', { name: 'Private burial, family only' }),
  ).toBeChecked();
  // The saved name is still on the Overview.
  await openSection(page, 'Overview', 'Overview');
  await expect(page.getByText('Margaret Hayes', { exact: true }).first()).toBeVisible();
});

test('Ready leads on: The person ready, Next opens Announcement with its h1; no axe violations after Ready', async ({ page }) => {
  await startPerson(page);
  await page.getByLabel('Their name').fill('Margaret Hayes');
  await page.getByRole('button', { name: 'Mark as ready' }).click();
  const next = page.getByRole('button', { name: 'Next: Announcement' });
  await expect(next).toBeVisible();
  expect(await violations(page)).toEqual([]);
  await next.click();
  const heading = page.getByRole('heading', { level: 1, name: 'Announcement' });
  await expect(heading).toBeVisible();
  await expect(heading).toBeFocused();
});

test("What you'll need in the header closes and reopens the panel, aria-expanded flips, focus stays on it; axe clean", async ({ page }) => {
  await startPerson(page);
  await openSection(page, 'Overview', 'Overview');
  const toggle = page.getByRole('banner').getByRole('button', { name: "What you'll need" });
  const panel = page.getByRole('complementary', { name: "What you'll need" });
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(panel).toBeVisible();
  expect(await violations(page)).toEqual([]);
  await toggle.click();
  await expect(panel).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toBeFocused();
  expect(await violations(page)).toEqual([]);
  await toggle.click();
  await expect(panel).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(toggle).toBeFocused();
  await expect(page.getByRole('button', { name: /(show|hide) checklist/i })).toHaveCount(0);
});

test('Announcement phone nudge: shows when Ready with focus on it, Got it keeps focus on the toggle and stays hidden after reload; axe clean (WEB-13)', async ({ page }) => {
  await startPerson(page);
  await page.getByLabel('Their name').fill('Margaret Hayes');
  await openSection(page, 'Announcement', 'Announcement');
  const nudge = page.getByRole('region', { name: 'The announcement is ready.' });
  const line = page.getByText('Open the Grievers Guidance phone app to begin sending it to your loved ones.');
  await expect(nudge).toHaveCount(0);
  const toggle = page.getByRole('button', { name: 'Mark as ready' });
  await toggle.click();
  await expect(page.getByRole('heading', { level: 2, name: 'The announcement is ready.' })).toBeVisible();
  await expect(line).toBeVisible();
  await expect(nudge).toBeFocused();
  // #803: focus moves to the card with no visible ring and no left bar.
  const focusStyle = await nudge.evaluate((el) => {
    const style = getComputedStyle(el);
    return { outlineColor: style.outlineColor, boxShadow: style.boxShadow };
  });
  expect(focusStyle.outlineColor).toBe('rgba(0, 0, 0, 0)');
  expect(focusStyle.boxShadow).not.toContain('-4px 0px 0px 0px');
  expect(await violations(page)).toEqual([]);
  const desktop = page.viewportSize();
  if (!desktop) {
    throw new Error('no viewport');
  }
  // At 375px the Got it button wraps below the text, stays right-aligned and 44px tall.
  await page.setViewportSize({ width: 375, height: 800 });
  const box = async (locator: typeof nudge) => {
    const found = await locator.boundingBox();
    if (!found) {
      throw new Error('no bounding box');
    }
    return found;
  };
  const gotIt = page.getByRole('button', { name: 'Got it' });
  const body = await box(line);
  const button = await box(gotIt);
  const card = await box(nudge);
  const paddingRight = await nudge.evaluate((el) => parseFloat(getComputedStyle(el).paddingRight));
  expect(button.y).toBeGreaterThanOrEqual(body.y + body.height);
  expect(Math.abs(card.x + card.width - paddingRight - (button.x + button.width))).toBeLessThanOrEqual(2);
  expect(button.height).toBeGreaterThanOrEqual(44);
  // Back to the desktop width: at 375px the side nav collapses and openSection cannot reach it.
  await page.setViewportSize(desktop);
  await page.getByRole('button', { name: 'Got it' }).click();
  await expect(nudge).toHaveCount(0);
  await expect(toggle).toBeFocused();
  await page.reload();
  await openSection(page, 'Announcement', 'Announcement');
  await expect(page.getByRole('button', { name: 'Mark as ready' })).toHaveAttribute('aria-pressed', 'true');
  await expect(nudge).toHaveCount(0);
  // Got it hides the nudge only until the section is marked ready again (#761).
  await page.getByRole('button', { name: 'Mark as ready' }).click();
  await expect(page.getByRole('button', { name: 'Mark as ready' })).toHaveAttribute('aria-pressed', 'false');
  await page.getByRole('button', { name: 'Mark as ready' }).click();
  await expect(nudge).toBeFocused();
});

test.describe('no sync while signed out (#520)', () => {
  test('the editor flow makes no /flows request (auth is off in this build)', async ({ page }) => {
    const flowRequests: string[] = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.startsWith('/flows')) {
        flowRequests.push(request.url());
      }
    });
    await startPerson(page);
    await page.getByLabel('Their name').fill('Margaret Hayes');
    await openSection(page, 'Overview', 'Overview');
    // Past the sync edit debounce (1 s), so a stray send would have shown up.
    await page.waitForTimeout(1500);
    expect(flowRequests).toEqual([]);
  });
});

test.describe('navigation (#566)', () => {
  test('the header shows the product name, and the side nav has Who you\'ve lost and no The person link or status words', async ({ page }) => {
    await startPerson(page);
    await expect(page.getByRole('banner').getByText('Grievers Guidance', { exact: true })).toBeVisible();
    await expect(nav(page).getByRole('button', { name: /^The person/ })).toHaveCount(0);
    await expect(nav(page).getByRole('link', { name: "Who you've lost" })).toBeVisible();
    await expect(nav(page).getByText('Not started')).toHaveCount(0);
    await expect(nav(page).getByText('Ready', { exact: true })).toHaveCount(0);
    await expect(nav(page).getByText('Not named yet')).toHaveCount(0);
  });

  test('the side nav stays on Your account after another screen and back, and on Who you\'ve lost', async ({ page }) => {
    await startPerson(page);
    await page.getByLabel('Their name').fill('Margaret Hayes');
    await openSection(page, 'Your account', 'Account');
    await expect(nav(page).getByRole('link', { name: 'Overview' })).toBeVisible();
    await openSection(page, 'Service', 'Service');
    await openSection(page, 'Your account', 'Account');
    await expect(nav(page).getByRole('link', { name: 'Overview' })).toBeVisible();
    await openSection(page, "Who you've lost", "Who you've lost");
    await expect(nav(page).getByRole('link', { name: 'Your account' })).toBeVisible();
    await expect(nav(page).getByRole('link', { name: "Who you've lost" })).toHaveAttribute('aria-current', 'page');
  });

  test('Back walks the editor screens in the order they were opened', async ({ page }) => {
    await startPerson(page);
    await page.getByLabel('Their name').fill('Margaret Hayes');
    await openSection(page, 'Overview', 'Overview');
    await openSection(page, 'Service', 'Service');
    await openSection(page, 'Your account', 'Account');
    await page.goBack();
    const service = page.getByRole('heading', { level: 1, name: 'Service' });
    await expect(service).toBeVisible();
    await expect(service).toBeFocused();
    await page.goBack();
    const overview = page.getByRole('heading', { level: 1, name: 'Overview' });
    await expect(overview).toBeVisible();
    await expect(overview).toBeFocused();
  });
});

test.describe('editor URLs (#849)', () => {
  const PERSON_PATH = /^\/people\/[0-9a-f-]{36}$/;
  const SERVICE_PATH = /^\/people\/[0-9a-f-]{36}\/service$/;
  const OBITUARY_PATH = /^\/people\/[0-9a-f-]{36}\/obituary$/;
  const pathname = (page: Page) => new URL(page.url()).pathname;

  test('a reload on Service stays on Service, and the address names the person by id, never the name', async ({ page }) => {
    await startPerson(page);
    await page.getByLabel('Their name').fill('Margaret Hayes');
    await openSection(page, 'Service', 'Service');
    expect(pathname(page)).toMatch(SERVICE_PATH);
    expect(page.url()).not.toContain('Margaret');
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'Service' })).toBeVisible();
    expect(pathname(page)).toMatch(SERVICE_PATH);
    await expect(nav(page).getByRole('link', { name: /^Service/ })).toHaveAttribute('aria-current', 'page');
  });

  test('Back and Forward walk the sections by URL, with focus on each h1', async ({ page }) => {
    await startPerson(page);
    await page.getByLabel('Their name').fill('Margaret Hayes');
    await openSection(page, 'Overview', 'Overview');
    expect(pathname(page)).toMatch(PERSON_PATH);
    await openSection(page, 'Service', 'Service');
    await openSection(page, 'Obituary', 'Obituary');
    expect(pathname(page)).toMatch(OBITUARY_PATH);
    await page.goBack();
    const service = page.getByRole('heading', { level: 1, name: 'Service' });
    await expect(service).toBeFocused();
    expect(pathname(page)).toMatch(SERVICE_PATH);
    await page.goBack();
    await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeFocused();
    expect(pathname(page)).toMatch(PERSON_PATH);
    await page.goForward();
    await expect(service).toBeFocused();
    expect(pathname(page)).toMatch(SERVICE_PATH);
  });

  test('a routed page opened from its address has no axe violations', async ({ page }) => {
    await startPerson(page);
    await page.getByLabel('Their name').fill('Margaret Hayes');
    await openSection(page, 'Service', 'Service');
    const address = page.url();
    await page.goto(address);
    await expect(page.getByRole('heading', { level: 1, name: 'Service' })).toBeVisible();
    expect(await violations(page)).toEqual([]);
    expect(await violations(page, { contrastOnly: true })).toEqual([]);
  });
});

test.describe('checklist item URLs (#856)', () => {
  test('open an item from Service, close it: back on Service, focus on the item', async ({ page }) => {
    await startPerson(page);
    await page.getByLabel('Their name').fill('Margaret Hayes');
    await openSection(page, 'Service', 'Service');
    const servicePath = new URL(page.url()).pathname;
    const opener = page.getByRole('complementary', { name: "What you'll need" }).getByRole('button', { name: 'Get a legal pronouncement of death' });
    await opener.click();
    await expect(page.getByRole('heading', { level: 1, name: 'Get a legal pronouncement of death' })).toBeFocused();
    expect(new URL(page.url()).pathname).toMatch(/^\/people\/[A-Za-z0-9-]+\/guide\/pronouncement$/);
    await page.getByRole('button', { name: 'Back' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Service' })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe(servicePath);
    await expect(opener).toBeFocused();
  });
});

test.describe('Who you\'ve lost and Your account URLs (#850)', () => {
  test('Back from /account returns to the page it was opened from, and Forward goes on', async ({ page }) => {
    await startPerson(page);
    await page.getByLabel('Their name').fill('Margaret Hayes');
    await openSection(page, 'Service', 'Service');
    const servicePath = new URL(page.url()).pathname;
    await openSection(page, 'Your account', 'Account');
    expect(new URL(page.url()).pathname).toBe('/account');
    await page.goBack();
    const service = page.getByRole('heading', { level: 1, name: 'Service' });
    await expect(service).toBeVisible();
    await expect(service).toBeFocused();
    expect(new URL(page.url()).pathname).toBe(servicePath);
    await page.goForward();
    await expect(page.getByRole('heading', { level: 1, name: 'Account' })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe('/account');
  });

  test('/people and /account open by address and survive a reload', async ({ page }) => {
    await startPerson(page);
    await page.getByLabel('Their name').fill('Margaret Hayes');
    await openSection(page, "Who you've lost", "Who you've lost");
    expect(new URL(page.url()).pathname).toBe('/people');
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: "Who you've lost" })).toBeVisible();
    await openSection(page, 'Your account', 'Account');
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'Account' })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe('/account');
  });

  test('the remove-person confirm step has no URL and Back still leaves Account', async ({ page }) => {
    await startPerson(page);
    await page.getByLabel('Their name').fill('Margaret Hayes');
    await openSection(page, 'Overview', 'Overview');
    await openSection(page, 'Your account', 'Account');
    await page.getByRole('button', { name: 'Remove Margaret Hayes' }).click();
    await expect(page.getByRole('button', { name: 'Yes, remove Margaret Hayes' })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe('/account');
    await page.goBack();
    await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible();
  });
});
