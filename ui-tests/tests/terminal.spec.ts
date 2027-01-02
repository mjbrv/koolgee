import { APIRequestContext, expect, Page, test } from '@playwright/test';

import { TOKEN } from '../settings.mjs';

/* The Terminal button and "Run in terminal" (extension/src/terminalbutton.ts). */

const FILE = 'ran-in-terminal.txt';

async function open(page: Page, path = '/lab/tree/commands.ipynb'): Promise<void> {
  await page.goto(`${path}?reset&token=${TOKEN}`);
  await expect(page.locator('#jupyterlab-splash')).toHaveCount(0, { timeout: 60_000 });
  await expect(page.locator('.kg-cb-term')).toBeVisible();
  await expect(notebook(page).locator('.jp-Cell').first()).toBeVisible();
}

const terminals = (page: Page) => page.locator('.jp-Terminal');
const notebook = (page: Page) => page.locator('.jp-NotebookPanel:not(.lm-mod-hidden)');

// Terminals outlive the page: close them and remove what they wrote.
test.afterEach(async ({ request }) => {
  const running = await (await request.get(`/api/terminals?token=${TOKEN}`)).json();
  for (const terminal of running) {
    await request.delete(`/api/terminals/${terminal.name}?token=${TOKEN}`);
  }
  await request.delete(`/api/contents/${FILE}?token=${TOKEN}`);
});

test('the Terminal button opens a terminal under the notebook, once', async ({ page }) => {
  await open(page);
  await page.locator('.kg-cb-term').click();
  await expect(terminals(page)).toBeVisible();

  // The lesson stays in view, above the terminal, which gets a fair share of the height.
  await expect(notebook(page)).toBeVisible();
  await expect
    .poll(async () => {
      const lesson = (await notebook(page).boundingBox())!;
      const terminal = (await terminals(page).boundingBox())!;
      return terminal.y >= lesson.y + lesson.height - 1 && terminal.height > 180;
    })
    .toBe(true);

  // A second press shows the same terminal.
  await page.locator('.kg-cb-term').click();
  await expect(terminals(page)).toHaveCount(1);

  // Opening another notebook leaves the terminal where it is.
  await page.evaluate(() => {
    void (window as any).jupyterapp.commands.execute('docmanager:open', { path: 'plain.ipynb' });
  });
  await expect(page.locator('.jp-MarkdownCell', { hasText: 'My own notes' })).toBeVisible();
  await expect(terminals(page)).toBeVisible();
});

test('the menu lists Show Terminal', async ({ page }) => {
  await open(page);
  await page.locator('.kg-cb-menu').click();
  await page.locator('.kg-burger-menu .lm-Menu-item', { hasText: 'Show Terminal' }).click();
  await expect(terminals(page)).toBeVisible();
});

test('Run in terminal types a lesson command into a terminal', async ({ page, request }) => {
  await open(page);
  // Only the block of commands has the button: not the Python block, and not
  // the command with a gap to fill in.
  const run = page.locator('.kg-run-term');
  await expect(run).toHaveCount(1);
  await expect(run).toHaveText('Run in terminal');

  await run.click();
  await expect(terminals(page)).toBeVisible();
  // The command made a file, whichever shell this computer has.
  await expect
    .poll(async () => (await request.get(`/api/contents/${FILE}?content=0&token=${TOKEN}`)).status(), {
      timeout: 30_000
    })
    .toBe(200);

  // A second run uses the terminal that is open.
  await run.click();
  await expect(terminals(page)).toHaveCount(1);
});

const running = async (request: APIRequestContext): Promise<number> =>
  (await (await request.get(`/api/terminals?token=${TOKEN}`)).json()).length;

test('a double click on the Terminal button opens one terminal', async ({ page, request }) => {
  await open(page);
  await page.locator('.kg-cb-term').dblclick();
  await expect(terminals(page)).toBeVisible();
  // Long enough for a second terminal to have shown up, had one been started.
  await page.waitForTimeout(1500);
  await expect(terminals(page)).toHaveCount(1);
  expect(await running(request)).toBe(1);
});

test('a terminal whose tab was closed comes back, in place of a new one', async ({ page, request }) => {
  await open(page);
  await page.locator('.kg-cb-term').click();
  await expect(terminals(page)).toBeVisible();

  // Closing the tab does not stop the terminal.
  await page.evaluate(() => {
    for (const tab of (window as any).jupyterapp.shell.widgets('down')) {
      tab.close();
    }
  });
  await expect(terminals(page)).toHaveCount(0);
  expect(await running(request)).toBe(1);

  await page.locator('.kg-cb-term').click();
  await expect(terminals(page)).toBeVisible();
  expect(await running(request)).toBe(1);
});
