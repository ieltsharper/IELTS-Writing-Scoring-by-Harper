// What a student wrote must survive a lost connection, a wrong clock, a reload, a log out and an
// expired session. All data here is made up and lives in the in-memory mock server.
import { expect, type Page, test } from '@playwright/test';

const API = 'http://localhost:8788';
const PASSWORD = 'harper-e2e-pass';
const PROMPT = 'Some people think university education should be free. Discuss both views.';

const helper = async (page: Page, path: string) =>
  (await page.request.get(`${API}/__test/${path}`)).json();

async function call<T>(page: Page, action: string, payload: unknown): Promise<T> {
  const token = await page.evaluate(() => localStorage.getItem('ielts.session'));
  const res = await page.request.post(`${API}/`, {
    headers: { 'Content-Type': 'text/plain' },
    data: JSON.stringify({ action, token, payload }),
  });
  const body = (await res.json()) as { ok: boolean; data: T; error?: unknown };
  expect(body.error).toBeUndefined();
  return body.data;
}

async function signUp(page: Page, email = 'keep@example.com') {
  await page.goto('#/signup');
  await page.getByLabel('Full name').fill('Keep Student');
  await page.getByLabel('Email address').fill(email);
  await page.getByLabel('Choose a password').fill(PASSWORD);
  await page.getByLabel('Class').selectOption({ label: 'IELTS 7' });
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Sign up' }).click();
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
}

async function logIn(page: Page, email = 'keep@example.com') {
  await page.getByLabel('Email address').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Log in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Log out' })).toBeVisible();
}

async function fillPractice(page: Page, text: string) {
  await page.goto('#/new?mode=practice');
  await page.getByLabel('Topic').selectOption({ label: 'Education' });
  await page.getByLabel('Essay type').selectOption({ label: 'Discussion' });
  await page.getByLabel('Task prompt').fill(PROMPT);
  await essay(page).fill(text);
}

const essay = (page: Page) => page.getByLabel('Your essay');
const offline = (page: Page) => page.route(`${API}/**`, (route) => route.abort());
const online = (page: Page) => page.unroute(`${API}/**`);

/** The essays of the students signed up here (the mock server also has demo essays). */
async function essays(page: Page) {
  const users = (await helper(page, 'table?name=Users')) as Array<{ id: string; name: string }>;
  const mine = users.filter((u) => u.name === 'Keep Student').map((u) => u.id);
  const all = (await helper(page, 'table?name=Essays')) as Array<{
    id: string;
    body: string;
    status: string;
    student_id: string;
  }>;
  return all.filter((e) => mine.includes(e.student_id));
}

/** Leaves the editor; waits for the other page, so the last save has been tried by then. */
async function leave(page: Page) {
  await page.goto('#/essays');
  await expect(page.getByRole('heading', { name: 'My essays' })).toBeVisible();
}

/** Starts a timed test whose text on the server is `body`, and opens it. */
async function openTest(page: Page, body: string): Promise<string> {
  const topicId = (await call<{ topics: Array<{ id: string }> }>(page, 'config.get', {})).topics[0]
    .id;
  const { id } = await call<{ id: string }>(page, 'essays.startTest', {
    taskType: 'task2',
    topicId,
    essayType: 'discussion',
    prompt: PROMPT,
  });
  await call(page, 'essays.saveDraft', { id, body, pasteAttempts: 0 });
  await page.goto(`#/write/${id}`);
  await expect(essay(page)).toHaveValue(body);
  return id;
}

test.beforeEach(async ({ page }) => {
  page.on('dialog', (d) => void d.accept());
  await helper(page, 'reset');
});

test('timed test: sentences the server never got are shown after it was submitted', async ({
  page,
}) => {
  await signUp(page);
  const id = await openTest(page, 'The first part.');
  await offline(page);
  await essay(page).fill('The first part. The last sentence.');
  await leave(page);
  await helper(page, `advance?ms=${45 * 60_000}`);
  await helper(page, 'hourly');
  await online(page);
  expect((await essays(page)).find((e) => e.id === id)).toMatchObject({
    status: 'pending',
    body: 'The first part.',
  });
  await page.goto(`#/write/${id}`);
  await expect(page).toHaveURL(new RegExp(`#/essays/${id}`));
  await expect(page.getByRole('alert')).toContainText('The last sentence.');
  await expect(page.getByRole('button', { name: 'Copy text' })).toBeVisible();
});

test('timed test: a slow computer clock does not bring back older text', async ({ page }) => {
  await helper(page, `advance?ms=${3600_000}`); // the computer is an hour behind the server
  await signUp(page);
  const id = await openTest(page, 'The first part.');
  await offline(page);
  await essay(page).fill('The first part. Typed offline.');
  await leave(page);
  await online(page);
  await page.goto(`#/write/${id}`);
  await expect(essay(page)).toHaveValue('The first part. Typed offline.');
});

test('timed test: text from another computer is shown and the text kept here is offered', async ({
  page,
}) => {
  await signUp(page);
  const id = await openTest(page, 'The first part.');
  await offline(page);
  await essay(page).fill('Typed here offline.');
  await leave(page);
  await online(page);
  await call(page, 'essays.saveDraft', { id, body: 'Typed on another computer.' });
  await page.goto(`#/write/${id}`);
  await expect(essay(page)).toHaveValue('Typed on another computer.');
  await page.getByRole('button', { name: 'Swap with the text below' }).click();
  await expect(essay(page)).toHaveValue('Typed here offline.');
});

test('practice: words typed while a draft is being saved are not lost', async ({ page }) => {
  await signUp(page);
  await fillPractice(page, 'First words.');
  let release: () => void = () => undefined;
  await page.route(
    `${API}/**`,
    async (route) => {
      await new Promise<void>((resolve) => (release = resolve));
      await route.continue();
    },
    { times: 1 },
  );
  await page.getByRole('button', { name: 'Save draft' }).click();
  await essay(page).pressSequentially(' More words.');
  release();
  await expect(page.getByText(/Draft saved at/)).toBeVisible();
  const url = page.url();
  await leave(page);
  await page.goto(url);
  await expect(essay(page)).toHaveValue('First words. More words.');
});

test('practice: a new essay comes back after a reload, before any save', async ({ page }) => {
  await signUp(page);
  await page.goto('#/new?mode=practice');
  await page.getByLabel('Task prompt').fill(PROMPT);
  await essay(page).fill('Not saved anywhere yet.');
  await page.reload();
  await expect(essay(page)).toHaveValue('Not saved anywhere yet.');
  await expect(page.getByLabel('Task prompt')).toHaveValue(PROMPT);
  // The student can still choose an empty page.
  await page.getByRole('button', { name: 'Start with an empty page' }).click();
  await expect(essay(page)).toHaveValue('');
});

test('practice: saves to the server by itself, once', async ({ page }) => {
  await page.clock.install();
  await signUp(page);
  await fillPractice(page, 'Saved by itself.');
  await page.clock.runFor(65_000);
  await expect
    .poll(async () => (await essays(page)).map((e) => e.body))
    .toEqual(['Saved by itself.']);
  await expect(page).toHaveURL(/#\/write\//);
  await essay(page).fill('Saved by itself again.');
  await page.clock.runFor(65_000);
  await expect
    .poll(async () => (await essays(page)).map((e) => e.body))
    .toEqual(['Saved by itself again.']);
});

test('practice: a save whose answer is lost does not make a second draft', async ({ page }) => {
  await page.clock.install();
  await signUp(page);
  await fillPractice(page, 'The answer is lost.');
  await page.route(`${API}/**`, async (route) => {
    await route.fetch();
    await route.abort();
  });
  await page.clock.runFor(65_000);
  await expect.poll(async () => (await essays(page)).length).toBe(1);
  await online(page);
  await essay(page).fill('The answer is lost. More.');
  await page.clock.runFor(130_000);
  await expect
    .poll(async () => (await essays(page)).map((e) => e.body))
    .toEqual(['The answer is lost. More.']);
});

test('practice: an expired session keeps the text and comes back to it', async ({ page }) => {
  await signUp(page);
  await page.goto('#/new?mode=practice');
  await essay(page).fill('Written before the session ended.');
  await fillPracticeFields(page);
  await call(page, 'auth.logout', {});
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByRole('heading', { name: 'Log in' })).toBeVisible();
  await logIn(page);
  await expect(essay(page)).toHaveValue('Written before the session ended.');
});

test('rewrite: comes back after a reload and after a save that failed', async ({ page }) => {
  // The demo student has an open rewrite request.
  const email = 'demo.an@example.com';
  await page.request.post(`${API}/`, {
    headers: { 'Content-Type': 'text/plain' },
    data: JSON.stringify({ action: 'auth.requestLink', payload: { email } }),
  });
  const { link } = (await helper(page, `login-link?email=${email}`)) as { link: string };
  await page.goto(link);
  await expect(page.getByRole('button', { name: 'Log out' })).toBeVisible();
  const requests = (await helper(page, 'table?name=RewriteRequests')) as Array<{
    essay_id: string;
    status: string;
  }>;
  const parent = requests.find((r) => r.status === 'requested')!.essay_id;
  await page.goto(`#/rewrite/${parent}`);
  await essay(page).fill('My better essay.');
  await page.reload();
  await expect(essay(page)).toHaveValue('My better essay.');
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText(/Draft saved at/)).toBeVisible();
  const url = page.url();
  await offline(page);
  await essay(page).fill('My better essay. Typed offline.');
  await leave(page);
  await online(page);
  await page.goto(url);
  await expect(essay(page)).toHaveValue('My better essay. Typed offline.');
});

async function fillPracticeFields(page: Page) {
  await page.getByLabel('Topic').selectOption({ label: 'Education' });
  await page.getByLabel('Essay type').selectOption({ label: 'Discussion' });
}

test('practice: Log out saves first, and the next student sees nothing', async ({ page }) => {
  await signUp(page);
  // Complete enough for the server: saved there.
  await fillPractice(page, 'Finished before logging out.');
  await page.getByRole('button', { name: 'Log out' }).click();
  await expect(page.getByRole('heading', { name: 'Log in' })).toBeVisible();
  expect((await essays(page)).map((e) => e.body)).toEqual(['Finished before logging out.']);

  // No topic yet, so only this browser can keep it.
  await logIn(page);
  await page.goto('#/new?mode=practice');
  await essay(page).fill('Only on this computer.');
  await page.getByRole('button', { name: 'Log out' }).click();
  await expect(page.getByRole('heading', { name: 'Log in' })).toBeVisible();

  await signUp(page, 'other@example.com');
  await page.goto('#/new?mode=practice');
  await expect(essay(page)).toHaveValue('');
  await page.getByRole('button', { name: 'Log out' }).click();
  await expect(page.getByRole('heading', { name: 'Log in' })).toBeVisible();

  await logIn(page);
  await page.goto('#/new?mode=practice');
  await expect(essay(page)).toHaveValue('Only on this computer.');
});
