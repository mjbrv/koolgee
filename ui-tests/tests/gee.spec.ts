import { expect, Page, test } from '@playwright/test';

import { TOKEN } from '../settings.mjs';
import { showFileBrowser } from './helpers';

/**
 * Ask Gee, with the Gee service played by the test: the page's calls to
 * koolGee's own `koolgee/gee/…` addresses are answered here, so no AI and no
 * account are needed.
 */

const allowance = {
  week: { used_usd: 0.01, limit_usd: 1, fraction: 0.01, resets_at: '2030-01-07T00:00:00Z' },
  month: { used_usd: 0.01, limit_usd: 3, fraction: 0.0033, resets_at: '2030-02-01T00:00:00Z' }
};

const signedIn = {
  configured: true,
  signedIn: true,
  user: { email: 'ada@example.test', name: 'Ada', plan: 'free', plan_label: 'Free' },
  allowance,
  models: [{ key: 'mock', label: 'Mock', provider: 'mock' }],
  default_model: 'mock'
};

const usage = { input_tokens: 10, output_tokens: 5, cost_usd: 0.0001 };

function stream(events: object[]): string {
  return events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
}

/** Gee's two turns: propose an edit to the cell asked about, then say it is done. */
async function playGee(page: Page, status: object): Promise<{ bodies: any[] }> {
  const seen = { bodies: [] as any[] };
  await page.route('**/koolgee/gee/status*', route => route.fulfill({ json: status }));
  await page.route('**/koolgee/gee/chat*', async route => {
    const body = route.request().postDataJSON();
    seen.bodies.push(body);
    const last = body.messages[body.messages.length - 1];
    const answered = last.content.some((block: any) => block.type === 'tool_result');
    const message = answered
      ? { role: 'assistant', content: [{ type: 'text', text: 'All done.' }] }
      : {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Here is a change.' },
            {
              type: 'tool_use',
              id: 'call-1',
              name: 'edit_cell',
              input: { cell_id: 'sum', new_source: '2 + 2', summary: 'Adds bigger numbers' }
            }
          ]
        };
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: stream([
        { type: 'text', text: (message.content[0] as any).text },
        { type: 'message', message, stop: answered ? 'end' : 'tool_use', usage, allowance }
      ])
    });
  });
  return seen;
}

async function open(page: Page, notebook: string): Promise<void> {
  await page.goto(`/lab/tree/${notebook}?reset&token=${TOKEN}`);
  await expect(page.locator('#jupyterlab-splash')).toHaveCount(0, { timeout: 60_000 });
  await showFileBrowser(page);
  await expect(page.locator('.jp-Notebook .jp-Cell').first()).toBeVisible();
}

test('Ask Gee stays out of the way where it is not set up', async ({ page }) => {
  await open(page, 'plain.ipynb');
  await expect(page.locator('body')).toHaveAttribute('data-kg-gee', 'off');
  await expect(page.locator('.kg-cb-gee')).toBeHidden();
});

test('asks for a sign-in before the chat', async ({ page }) => {
  await playGee(page, { configured: true, signedIn: false });
  await open(page, 'plain.ipynb');
  await page.locator('.kg-cb-gee').click();
  const panel = page.locator('#kg-gee');
  await expect(panel.locator('input[type="email"]')).toBeVisible();
  await expect(panel.locator('input[type="password"]')).toBeVisible();
  await expect(panel.locator('.kg-gee-input')).toHaveCount(0);
});

test('a question about a cell shows the change in red and green, and Accept applies it', async ({
  page
}) => {
  const seen = await playGee(page, signedIn);
  await open(page, 'plain.ipynb');

  const code = page.locator('.jp-Notebook .jp-CodeCell').first();
  await code.click();
  await page.evaluate(() =>
    (window as any).jupyterapp.commands.execute('course-kit:gee-ask-cell')
  );
  const panel = page.locator('#kg-gee');
  await panel.locator('.kg-gee-input').fill('make the numbers bigger');
  await panel.locator('.kg-gee-input').press('Enter');

  // The question carries the cell it was asked from.
  await expect.poll(() => seen.bodies.length).toBeGreaterThan(0);
  const question = JSON.stringify(seen.bodies[0].messages[0]);
  expect(question).toContain('attached_cell');
  expect(question).toContain('1 + 1');

  // The proposal: removed line in red, added line in green, in the chat and on the cell.
  const card = panel.locator('.kg-gee-proposal');
  await expect(card.locator('.kg-diff-del')).toContainText('1 + 1');
  await expect(card.locator('.kg-diff-add')).toContainText('2 + 2');
  await expect(page.locator('.jp-Notebook .kg-gee-proposal .kg-diff-add')).toContainText('2 + 2');
  // Nothing changes before the learner agrees.
  await expect(code.locator('.cm-content')).toHaveText('1 + 1');

  await card.locator('.kg-gee-accept').click();
  await expect(code.locator('.cm-content')).toHaveText('2 + 2');
  await expect(panel).toContainText('All done.');
  await expect(page.locator('.jp-Notebook .kg-gee-proposal')).toHaveCount(0);
});

test('Reject leaves the cell as it was', async ({ page }) => {
  await playGee(page, signedIn);
  await open(page, 'plain.ipynb');
  await page.locator('.kg-cb-gee').click();
  const panel = page.locator('#kg-gee');
  await panel.locator('.kg-gee-input').fill('make the numbers bigger');
  await panel.locator('.kg-gee-input').press('Enter');
  await panel.locator('.kg-gee-proposal .kg-gee-reject').click();
  await expect(panel).toContainText('All done.');
  await expect(page.locator('.jp-Notebook .jp-CodeCell .cm-content').first()).toHaveText('1 + 1');
});

test('Accept does not write over what was typed in the cell after the proposal', async ({ page }) => {
  await playGee(page, signedIn);
  await open(page, 'plain.ipynb');
  await page.locator('.kg-cb-gee').click();
  const panel = page.locator('#kg-gee');
  await panel.locator('.kg-gee-input').fill('make the numbers bigger');
  await panel.locator('.kg-gee-input').press('Enter');
  const card = panel.locator('.kg-gee-proposal');
  await expect(card.locator('.kg-diff-add')).toContainText('2 + 2');

  // The learner carries on typing in the cell before deciding.
  const code = page.locator('.jp-Notebook .jp-CodeCell').first();
  await code.locator('.cm-content').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(' + 5');
  await expect(code.locator('.cm-content')).toHaveText('1 + 1 + 5');

  await card.locator('.kg-gee-accept').click();
  await expect(panel).toContainText('so the edit was not applied');
  await expect(code.locator('.cm-content')).toHaveText('1 + 1 + 5');
});

test('New chat while a change waits for an answer starts a clean chat', async ({ page }) => {
  const seen = await playGee(page, signedIn);
  await open(page, 'plain.ipynb');
  await page.locator('.kg-cb-gee').click();
  const panel = page.locator('#kg-gee');
  await panel.locator('.kg-gee-input').fill('make the numbers bigger');
  await panel.locator('.kg-gee-input').press('Enter');
  await expect(panel.locator('.kg-gee-proposal')).toBeVisible();

  await panel.locator('button[aria-label="New chat"]').click();
  await expect(panel.locator('.kg-gee-proposal')).toHaveCount(0);
  await expect(page.locator('.jp-Notebook .kg-gee-proposal')).toHaveCount(0);

  await panel.locator('.kg-gee-input').fill('hello again');
  await panel.locator('.kg-gee-input').press('Enter');
  await expect.poll(() => seen.bodies.length).toBe(2);
  // Nothing of the old chat, the unanswered change included, is in the new one.
  const messages = seen.bodies[1].messages;
  expect(messages).toHaveLength(1);
  expect(messages[0].content.every((block: any) => block.type === 'text')).toBe(true);
  expect(JSON.stringify(messages)).not.toContain('make the numbers bigger');
});

test('the Gee button on a cell asks about that cell, not one right-clicked earlier', async ({ page }) => {
  await playGee(page, signedIn);
  await open(page, 'plain.ipynb');
  const cells = page.locator('.jp-Notebook .jp-Cell');
  // Right-click the first cell and close its menu without choosing anything.
  await cells.first().click({ button: 'right' });
  await page.keyboard.press('Escape');
  // Then work in the code cell and use its own Gee button.
  const code = page.locator('.jp-Notebook .jp-CodeCell').first();
  await code.click();
  const number = (await cells.evaluateAll((all, node) => all.indexOf(node as Element), await code.elementHandle())) + 1;
  expect(number).toBeGreaterThan(1);
  await page.evaluate(() =>
    (window as any).jupyterapp.commands.execute('course-kit:gee-ask-cell', { toolbar: true })
  );
  await expect(page.locator('#kg-gee .kg-gee-about .kg-gee-chip-cell')).toHaveText(`Cell ${number}`);
});

test('a reply never fetches an image from the web', async ({ page }) => {
  await page.route('**/koolgee/gee/status*', route => route.fulfill({ json: signedIn }));
  const text =
    'Here you go.\n\n![chart](https://images.example.test/a.png?d=secret)\n\n' +
    '<img src="https://images.example.test/b.png?d=secret" alt="">\n\n' +
    'See [the docs](https://docs.example.test/page).';
  await page.route('**/koolgee/gee/chat*', route =>
    route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: stream([
        { type: 'text', text },
        { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text }] }, stop: 'end', usage, allowance }
      ])
    })
  );
  const fetched: string[] = [];
  page.on('request', request => {
    if (request.url().includes('images.example.test')) {
      fetched.push(request.url());
    }
  });
  await open(page, 'plain.ipynb');
  await page.locator('.kg-cb-gee').click();
  const panel = page.locator('#kg-gee');
  await panel.locator('.kg-gee-input').fill('show me a chart');
  await panel.locator('.kg-gee-input').press('Enter');

  const prose = panel.locator('.kg-gee-prose');
  await expect(prose).toContainText('[image: chart]');
  await expect(prose).toContainText('[image]');
  await expect(prose.locator('img')).toHaveCount(0);
  // A link is fine: it goes nowhere until it is clicked.
  await expect(prose.locator('a[href="https://docs.example.test/page"]')).toHaveCount(1);
  expect(fetched).toEqual([]);
});

/** Gee played step by step: `steps[n]` builds the n-th reply from the request it answers. */
async function scriptGee(page: Page, steps: Array<(body: any) => any[]>): Promise<{ bodies: any[] }> {
  const seen = { bodies: [] as any[] };
  await page.route('**/koolgee/gee/status*', route => route.fulfill({ json: signedIn }));
  await page.route('**/koolgee/gee/chat*', async route => {
    const body = route.request().postDataJSON();
    const content = steps[Math.min(seen.bodies.length, steps.length - 1)](body);
    seen.bodies.push(body);
    const calls = content.some(block => block.type === 'tool_use');
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: stream([
        ...content.filter(block => block.type === 'text').map(block => ({ type: 'text', text: block.text })),
        { type: 'message', message: { role: 'assistant', content }, stop: calls ? 'tool_use' : 'end', usage, allowance }
      ])
    });
  });
  return seen;
}

const lastResult = (body: any): string =>
  body.messages[body.messages.length - 1].content.find((block: any) => block.type === 'tool_result')?.content ?? '';

test('after Gee makes a notebook, its next changes go into that notebook', async ({ page }) => {
  const name = `gee-made-${Date.now()}.ipynb`;
  const seen = await scriptGee(page, [
    () => [
      {
        type: 'tool_use',
        id: 'call-1',
        name: 'create_notebook',
        input: { path: name, cells: [{ cell_type: 'markdown', source: '# Practice' }], summary: 'A start' }
      }
    ],
    () => [
      {
        type: 'tool_use',
        id: 'call-2',
        name: 'add_cell',
        input: { after_cell_id: '', cell_type: 'code', source: 'print(42)', summary: 'One more cell' }
      }
    ],
    () => [{ type: 'text', text: 'All done.' }]
  ]);
  await open(page, 'plain.ipynb');
  await page.locator('.kg-cb-gee').click();
  const panel = page.locator('#kg-gee');
  await panel.locator('.kg-gee-input').fill('write a new notebook');
  await panel.locator('.kg-gee-input').press('Enter');

  await panel.locator('.kg-gee-accept', { hasText: 'Create notebook' }).click();
  await panel.locator('.kg-gee-accept', { hasText: 'Add cell' }).click();
  await expect(panel).toContainText('All done.');

  // Gee was told the new notebook is now the one its tools act on.
  expect(lastResult(seen.bodies[1])).toContain('It is now the open notebook');
  // The added cell is in the new notebook, not in the one that was open before.
  const made = page.locator('.jp-NotebookPanel').filter({ hasText: 'Practice' });
  await expect(made.locator('.jp-CodeCell .cm-content').first()).toHaveText('print(42)');
  const before = page.locator('.jp-NotebookPanel').filter({ hasText: 'My own notes' });
  await expect(before).toHaveCount(1);
  await expect(before).not.toContainText('print(42)');
});

test('Stop ends a cell that Gee is running', async ({ page }) => {
  const seen = await scriptGee(page, [
    () => [
      {
        type: 'tool_use',
        id: 'call-1',
        name: 'add_cell',
        input: { after_cell_id: '', cell_type: 'code', source: 'import time\nwhile True:\n    time.sleep(0.2)', summary: 'A cell that never ends' }
      }
    ],
    body => [
      {
        type: 'tool_use',
        id: 'call-2',
        name: 'run_cell',
        input: { cell_id: /id "([^"]+)"/.exec(lastResult(body))?.[1] ?? '' }
      }
    ],
    () => [{ type: 'text', text: 'Never reached.' }]
  ]);
  await open(page, 'plain.ipynb');
  await page.locator('.kg-cb-gee').click();
  const panel = page.locator('#kg-gee');
  await panel.locator('.kg-gee-input').fill('add a slow cell and run it');
  await panel.locator('.kg-gee-input').press('Enter');

  await panel.locator('.kg-gee-accept', { hasText: 'Add cell' }).click();
  await panel.locator('.kg-gee-accept', { hasText: 'Run' }).click();
  // The cell is running: its prompt shows the star.
  const slow = page.locator('.jp-Notebook .jp-CodeCell').first();
  await expect(slow.locator('.jp-InputArea-prompt')).toContainText('*', { timeout: 60_000 });

  await panel.locator('.kg-gee-send').click();
  await expect(panel).toContainText('Stopped.');
  await expect(panel.locator('.kg-gee')).not.toHaveClass(/kg-gee-busy/);
  // The kernel was interrupted, so the cell ends (koolGee shows that as "Stopped") instead of running on.
  await expect(slow.locator('.kg-err')).toContainText('Stopped', { timeout: 30_000 });
  await expect(slow.locator('.jp-InputArea-prompt')).not.toContainText('*');
  expect(seen.bodies.length).toBe(2);
});

/** koolGee's chat store, played in the test: what was saved, and the list it answers. */
async function playChats(page: Page): Promise<{ saved: Map<string, any> }> {
  const store = { saved: new Map<string, any>() };
  const list = () => ({
    chats: [...store.saved.values()]
      .map(({ id, title, notebook, created, updated }) => ({ id, title, notebook, created, updated }))
      .reverse()
  });
  await page.route('**/koolgee/gee/chats**', async route => {
    const request = route.request();
    const id = new URL(request.url()).pathname.split('/chats/')[1];
    if (request.method() === 'PUT') {
      const now = new Date().toISOString();
      const chat = { ...request.postDataJSON(), id, created: store.saved.get(id)?.created ?? now, updated: now };
      store.saved.delete(id);
      store.saved.set(id, chat);
      return route.fulfill({ json: chat });
    }
    if (request.method() === 'DELETE') {
      store.saved.delete(id);
      return route.fulfill({ json: list() });
    }
    if (id) {
      const chat = store.saved.get(id);
      return chat ? route.fulfill({ json: chat }) : route.fulfill({ status: 404, json: { error: { message: 'gone' } } });
    }
    return route.fulfill({ json: list() });
  });
  return store;
}

test('a chat is saved, listed under Past chats, opened again and deleted', async ({ page }) => {
  // Signed in from the first moment; the replies are scripted once the cell's id is known.
  await page.route('**/koolgee/gee/status*', route => route.fulfill({ json: signedIn }));
  await open(page, 'plain.ipynb');
  const cellId = await page.evaluate(() => {
    const app = (window as any).jupyterapp;
    return app.shell.currentWidget.content.widgets[1].model.id as string;
  });
  const seen = await scriptGee(page, [
    () => [
      { type: 'text', text: 'I will change it.' },
      {
        type: 'tool_use',
        id: 'call-1',
        name: 'edit_cell',
        input: { cell_id: cellId, new_source: '2 + 3', summary: 'Add other numbers' }
      }
    ],
    () => [{ type: 'text', text: 'Changed to **2 + 3**.' }],
    () => [{ type: 'text', text: 'A second chat.' }],
    () => [{ type: 'text', text: 'Carrying on.' }]
  ]);
  // After the replies, so that the list of chats is answered here and not as a reply.
  const store = await playChats(page);
  await page.locator('.kg-cb-gee').click();
  const panel = page.locator('#kg-gee');
  const input = panel.locator('.kg-gee-input');

  await input.fill('Change the sum to 2 + 3');
  await input.press('Enter');
  await panel.locator('.kg-gee-log .kg-gee-accept').click();
  await expect(panel).toContainText('Changed to 2 + 3.');
  await expect.poll(() => store.saved.size).toBe(1);
  const first = [...store.saved.values()][0];
  expect(first.title).toBe('Change the sum to 2 + 3');
  expect(first.notebook).toBe('plain.ipynb');
  expect(first.transcript.map((item: any) => item.kind)).toEqual(['user', 'text', 'proposal', 'text']);
  expect(first.transcript[2].answer).toBe('accept');

  // A new chat, with its own question.
  await panel.locator('.kg-gee-icon-button[aria-label="New chat"]').click();
  await input.fill('Something else');
  await input.press('Enter');
  await expect(panel).toContainText('A second chat.');
  await expect.poll(() => store.saved.size).toBe(2);

  // The list: newest first, saying where the chats are kept.
  await panel.locator('.kg-gee-past-button').click();
  const rows = panel.locator('.kg-gee-past-row');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText('Something else');
  await expect(rows.nth(0)).toContainText('Open now');
  await expect(rows.nth(1)).toContainText('Change the sum to 2 + 3');
  await expect(rows.nth(1)).toContainText('plain.ipynb');
  await expect(panel.locator('.kg-gee-past')).toContainText('saved on this computer only');
  await expect(panel.locator('.kg-gee-log')).toBeHidden();

  // Opening the first chat draws it again, with the change shown as decided.
  await rows.nth(1).locator('.kg-gee-past-open-chat').click();
  await expect(panel.locator('.kg-gee-past')).toBeHidden();
  const log = panel.locator('.kg-gee-log');
  await expect(log).toContainText('Change the sum to 2 + 3');
  await expect(log).toContainText('Changed to 2 + 3.');
  await expect(log).not.toContainText('A second chat.');
  await expect(log.locator('.kg-gee-proposal')).toContainText('Accepted');
  await expect(log.locator('.kg-gee-proposal button')).toHaveCount(0);

  // Carrying on sends the whole earlier chat, and saves under the same chat.
  await input.fill('And now?');
  await input.press('Enter');
  await expect(log).toContainText('Carrying on.');
  const sent = seen.bodies[seen.bodies.length - 1].messages;
  expect(sent.length).toBe(5);
  expect(JSON.stringify(sent[0])).toContain('Change the sum to 2 + 3');
  await expect.poll(() => store.saved.get(first.id)?.transcript.length).toBe(6);
  expect(store.saved.size).toBe(2);

  // Deleting asks first.
  await panel.locator('.kg-gee-past-button').click();
  const other = panel.locator('.kg-gee-past-row', { hasText: 'Something else' });
  await other.hover();
  await other.locator('.kg-gee-past-delete').click();
  await expect(panel.locator('.kg-gee-past-confirm')).toContainText('Delete');
  await panel.locator('.kg-gee-past-confirm .kg-gee-link').click();
  await expect(panel.locator('.kg-gee-past-row')).toHaveCount(2);
  await other.hover();
  await other.locator('.kg-gee-past-delete').click();
  await panel.locator('.kg-gee-past-yes').click();
  await expect(panel.locator('.kg-gee-past-row')).toHaveCount(1);
  expect([...store.saved.keys()]).toEqual([first.id]);
  await panel.locator('.kg-gee-past-head .kg-gee-link').click();
  await expect(log).toContainText('Carrying on.');
});

test('Past chats gives way to a question, and marks the first chat as open', async ({ page }) => {
  await scriptGee(page, [
    () => [{ type: 'text', text: 'First answer.' }],
    () => [{ type: 'text', text: 'It adds numbers.' }]
  ]);
  const store = await playChats(page);
  await open(page, 'plain.ipynb');
  await page.locator('.kg-cb-gee').click();
  const panel = page.locator('#kg-gee');
  await panel.locator('.kg-gee-input').fill('Hello');
  await panel.locator('.kg-gee-input').press('Enter');
  await expect.poll(() => store.saved.size).toBe(1);

  await panel.locator('.kg-gee-past-button').click();
  await expect(panel.locator('.kg-gee-past-current')).toContainText('Open now');
  // Asked from the notebook while the list covers the chat.
  await page.locator('.jp-Notebook .jp-CodeCell').first().click();
  await page.evaluate(() => (window as any).jupyterapp.commands.execute('course-kit:gee-explain-cell'));
  await expect(panel.locator('.kg-gee-past')).toBeHidden();
  await expect(panel.locator('.kg-gee-log')).toBeVisible();
  await expect(panel.locator('.kg-gee-log')).toContainText('It adds numbers.');

  // Deleting the chat on screen empties it and leaves the list open.
  await expect.poll(() => [...store.saved.values()][0].transcript.length).toBe(4);
  await panel.locator('.kg-gee-past-button').click();
  await panel.locator('.kg-gee-past-row').hover();
  await panel.locator('.kg-gee-past-delete').click();
  await panel.locator('.kg-gee-past-yes').click();
  await expect(panel.locator('.kg-gee-past')).toContainText('No past chats yet');
  await panel.locator('.kg-gee-past-head .kg-gee-link').click();
  await expect(panel.locator('.kg-gee-welcome')).toBeVisible();
  expect(store.saved.size).toBe(0);
});

test('signing out saves the chat first, and the next account does not see it', async ({ page }) => {
  await scriptGee(page, [() => [{ type: 'text', text: 'For Ada only.' }]]);
  const store = await playChats(page);
  const order: string[] = [];
  page.on('request', request => {
    if (request.method() === 'PUT' && request.url().includes('/gee/chats/')) {
      order.push('save');
    }
  });
  // The reply is still on its way when Ada signs out.
  await page.route('**/koolgee/gee/chat', () => undefined);
  await page.route('**/koolgee/gee/logout', route => {
    order.push('logout');
    return route.fulfill({ json: { configured: true, signedIn: false } });
  });
  await page.route('**/koolgee/gee/login', route =>
    route.fulfill({ json: { ...signedIn, user: { ...signedIn.user, email: 'bob@example.test', name: 'Bob' } } })
  );
  await open(page, 'plain.ipynb');
  await page.locator('.kg-cb-gee').click();
  const panel = page.locator('#kg-gee');
  await panel.locator('.kg-gee-input').fill('A private question');
  await panel.locator('.kg-gee-input').press('Enter');
  await expect(panel.locator('.kg-gee-typing')).toBeVisible();
  await panel.locator('.kg-gee-account .kg-gee-link', { hasText: 'Sign out' }).click();
  await panel.locator('input[type="email"]').fill('bob@example.test');
  await panel.locator('input[type="password"]').fill('test-password');
  await panel.locator('.kg-gee-signin button[type="submit"]').click();
  await expect(panel.locator('.kg-gee-welcome')).toContainText('Hi Bob');
  await expect(panel.locator('.kg-gee-log')).not.toContainText('A private question');
  expect(order).toEqual(['save', 'logout']);
  expect([...store.saved.values()][0].account).toBe('ada@example.test');
});
