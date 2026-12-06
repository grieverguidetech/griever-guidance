import { expect, test as base } from '@playwright/test';

/**
 * The CMS specs' `test`. Every page starts with the first-visit guide already seen (WEB-17), because
 * with empty storage it opens by itself on the empty Overview and makes the rest of the page inert.
 * welcome.spec.ts turns it off with `test.use({ introSeen: false })`.
 */
export const test = base.extend<{ introSeen: boolean }>({
  introSeen: [true, { option: true }],
  page: async ({ page, introSeen }, use) => {
    if (introSeen) {
      await page.addInitScript(() => window.localStorage.setItem('gg.introSeen.v1', '1'));
    }
    await use(page);
  },
});

export { expect };
