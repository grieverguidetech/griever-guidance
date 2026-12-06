import AxeBuilder from '@axe-core/playwright';
import { expect, test } from './fixtures';

/**
 * The first-visit guide (WEB-17, #1120). Runs only through playwright.cms.config.ts (auth off, editor on).
 * Here the guide has not been seen, so it opens on the empty Overview.
 */
test.use({ introSeen: false });

test('opens on the empty Overview, passes axe, and Escape returns focus to the Overview heading', async ({ page }) => {
  await page.goto('/');
  const dialogTitle = page.getByRole('heading', { level: 2, name: 'How this site works' });
  await expect(dialogTitle).toBeVisible();

  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .disableRules(['color-contrast'])
    .analyze();
  expect(violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);

  await page.keyboard.press('Escape');
  await expect(dialogTitle).toBeHidden();
  await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeFocused();
});
