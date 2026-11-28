const { test, expect } = require('@playwright/test');
const { reset, openSettings, switchAccount } = require('./support.cjs');

const row = (page, id) => page.locator(`.user-row[data-user-id="${id}"]`);
const feedback = (page, id) => row(page, id).locator('.user-operation-status');
const recovery = (page, id, action) => row(page, id).locator(`[data-user-recovery="${action}"]`);
const save = (page, id) => row(page, id).getByRole('button', { name: 'Save', exact: true });
const userName = (page, id) => row(page, id).locator('.user-name-input');

async function users(page) {
    const response = await page.request.get('/api/users');
    expect(response.ok()).toBe(true);
    return (await response.json()).users;
}

async function add(page, suffix, { role = 'normal', password = 'feature65-password' } = {}) {
    const response = await page.request.post('/api/users', { data: {
        username: `f65-${suffix}`, name: `Feature 65 ${suffix}`, password, role,
    } });
    expect(response.status()).toBe(201);
    return response.json();
}

async function ready(page) {
    await page.route('**/api/events', route => route.abort());
    await page.reload();
    await expect.poll(() => page.evaluate(() => Boolean(tagCapabilities?.user_administration))).toBe(true);
    await openSettings(page);
    await page.getByRole('button', { name: 'Users', exact: true }).click();
    await expect(row(page, 'new').getByLabel('New login name')).toBeVisible();
}

async function createDraft(page, suffix) {
    await row(page, 'new').getByLabel('New login name').fill(`f65-${suffix}`);
    await row(page, 'new').getByLabel('New user name').fill(`Feature 65 ${suffix}`);
}

async function gate(page, path, method, { committed = false } = {}) {
    const requests = [];
    const releases = [];
    let released = false;
    let delivered = 0;
    await page.route(url => url.pathname === path, async route => {
        if (route.request().method() !== method) return route.continue();
        requests.push(route.request().postDataJSON());
        const response = committed ? await route.fetch() : null;
        if (!released) await new Promise(resolve => releases.push(resolve));
        if (response) await route.fulfill({ response }).catch(() => {});
        else await route.continue().catch(() => {});
        delivered++;
    });
    return {
        requests,
        delivered: () => delivered,
        release() { released = true; releases.splice(0).forEach(resolve => resolve()); },
    };
}

async function missingReceipts(page) {
    await page.route('**/api/mutations/*', route => route.fulfill({
        status: 404, json: { error: 'Mutation unavailable', final: false, server_time: Date.now() },
    }));
}

async function assertNoSecret(page, secret) {
    const snapshot = await page.evaluate(() => JSON.stringify({
        local: { ...localStorage }, session: { ...sessionStorage },
        pending: tagMutations.pending(), users: managedUsers, draft: managedUserDraft,
        administration: userAdministration.snapshot(),
        metrics: VDL.userAdministrationMetrics(),
    }));
    expect(snapshot).not.toContain(secret);
}

test.beforeEach(async ({ page }) => {
    await reset(page);
    // The browser fixture resets downloads but deliberately retains accounts.
    for (const entry of await users(page)) {
        if (entry.username.startsWith('f65-')) {
            expect((await page.request.delete(`/api/users/${entry.id}`)).ok()).toBe(true);
        }
    }
});
test.setTimeout(25_000);

for (const theme of ['light', 'dark']) {
    test(`${theme} suspension and restore show immediate feedback and retain confirmed authority without SSE`, async ({ page }, testInfo) => {
        const first = await add(page, 'suspend');
        const second = await add(page, 'independent');
        await ready(page);
        await page.evaluate(value => applyTheme(value), theme);
        await page.emulateMedia({ reducedMotion: 'reduce' });
        const held = await gate(page, `/api/users/${first.id}`, 'PATCH');
        let reads = 0;
        await page.route(url => url.pathname === '/api/users', route => {
            if (route.request().method() === 'GET') reads++;
            return route.fulfill({ status: 503, json: { error: 'Collection unavailable' } });
        });
        try {
            const measured = await row(page, first.id).getByRole('button', { name: 'Suspend', exact: true }).evaluate(button => {
                const start = performance.now();
                const id = button.closest('.user-row').dataset.userId;
                button.click();
                return { elapsed: performance.now() - start,
                    text: document.querySelector(`.user-row[data-user-id="${id}"] .user-operation-status`).textContent };
            });
            expect(measured.elapsed).toBeLessThan(50);
            expect(measured.text).toContain('Suspending…');
            await testInfo.attach('user-administration-local-feedback', {
                body: JSON.stringify({ theme, local_feedback_ms: measured.elapsed }), contentType: 'application/json',
            });
            await expect(feedback(page, first.id)).toContainText('Suspending…');
            await expect(row(page, first.id).getByRole('button', { name: 'Suspend', exact: true })).toBeDisabled();
            await expect(row(page, second.id).getByRole('button', { name: 'Suspend', exact: true })).toBeEnabled();
            expect((await users(page)).find(entry => entry.id === first.id).suspended).toBe(false);
            await page.evaluate(id => { setUserSuspended(id, true); setUserSuspended(id, true); }, first.id);
            await expect.poll(() => held.requests.length).toBe(1);
            expect(held.requests[0]).toMatchObject({ suspended: true, expected_revision: first.revision });
            expect(held.requests[0].client_mutation_id).toBeTruthy();
            held.release();
            await expect(row(page, first.id).getByRole('button', { name: 'Resume', exact: true })).toBeEnabled();
            expect(reads).toBe(0);
            const restoring = await gate(page, `/api/users/${first.id}`, 'PATCH');
            try {
                await row(page, first.id).getByRole('button', { name: 'Resume', exact: true }).click();
                await expect(feedback(page, first.id)).toContainText('Restoring…');
                expect((await users(page)).find(entry => entry.id === first.id).suspended).toBe(true);
                restoring.release();
                await expect(row(page, first.id).getByRole('button', { name: 'Suspend', exact: true })).toBeEnabled();
            } finally { restoring.release(); }
        } finally { held.release(); }
    });
}

test('creation guards repeated Save and confirms the new account directly without another users read', async ({ page }) => {
    await ready(page);
    await createDraft(page, 'created');
    const held = await gate(page, '/api/users', 'POST');
    let reads = 0;
    page.on('request', request => {
        if (new URL(request.url()).pathname === '/api/users' && request.method() === 'GET') reads++;
    });
    try {
        await save(page, 'new').focus();
        await page.keyboard.press('Enter');
        await expect(feedback(page, 'new')).toContainText('Creating user…');
        await page.evaluate(() => { addUser({ preventDefault() {} }); addUser({ preventDefault() {} }); });
        await expect.poll(() => held.requests.length).toBe(1);
        expect((await users(page)).filter(entry => entry.username === 'f65-created')).toHaveLength(0);
        await assertNoSecret(page, held.requests[0].password);
        held.release();
        const dialog = page.getByRole('dialog', { name: 'User added', exact: true });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByLabel('Initial password')).toHaveValue(held.requests[0].password);
        await dialog.getByRole('button', { name: 'Done', exact: true }).click();
        await expect(page.getByLabel('Login name for f65-created', { exact: true })).toBeVisible();
        expect(reads).toBe(0);
        expect((await users(page)).filter(entry => entry.username === 'f65-created')).toHaveLength(1);
    } finally { held.release(); }
});

test('an older save preserves newer typing and focus while its canonical account changes independently', async ({ page }) => {
    const entry = await add(page, 'draft');
    await ready(page);
    await userName(page, entry.id).fill('Submitted name');
    const held = await gate(page, `/api/users/${entry.id}`, 'PATCH');
    try {
        await save(page, entry.id).click();
        await expect(feedback(page, entry.id)).toContainText('Saving user…');
        await userName(page, entry.id).fill('Newer unsaved name');
        await userName(page, entry.id).focus();
        held.release();
        await expect.poll(async () => (await users(page)).find(user => user.id === entry.id).name).toBe('Submitted name');
        await expect(userName(page, entry.id)).toHaveValue('Newer unsaved name');
        await expect(userName(page, entry.id)).toBeFocused();
        await expect(save(page, entry.id)).toBeEnabled();
    } finally { held.release(); }
});

test('a pending role change cannot alter confirmed permissions and leaves unrelated users usable', async ({ page }) => {
    const entry = await add(page, 'promote');
    const independent = await add(page, 'other');
    await ready(page);
    await row(page, entry.id).locator('.user-role-input').selectOption('admin');
    const held = await gate(page, `/api/users/${entry.id}`, 'PATCH');
    try {
        await save(page, entry.id).click();
        await expect(feedback(page, entry.id)).toContainText('Saving user…');
        expect((await users(page)).find(user => user.id === entry.id).roles).toEqual(['normal']);
        await expect(row(page, independent.id).getByRole('button', { name: 'Suspend', exact: true })).toBeEnabled();
        await row(page, independent.id).getByRole('button', { name: 'Suspend', exact: true }).click();
        await expect(row(page, independent.id).getByRole('button', { name: 'Resume', exact: true })).toBeEnabled();
        held.release();
        await expect(row(page, entry.id).locator('.user-role-input')).toHaveValue('admin');
    } finally { held.release(); }
});

test('confirmed removal retains its pending row and cancellation sends no write', async ({ page }) => {
    const entry = await add(page, 'remove');
    await ready(page);
    let writes = 0;
    page.on('request', request => {
        if (new URL(request.url()).pathname === `/api/users/${entry.id}` && request.method() === 'DELETE') writes++;
    });
    await row(page, entry.id).getByRole('button', { name: 'Remove', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Remove user?', exact: true });
    await expect(dialog).toContainText(entry.name);
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(writes).toBe(0);
    const held = await gate(page, `/api/users/${entry.id}`, 'DELETE');
    try {
        await row(page, entry.id).getByRole('button', { name: 'Remove', exact: true }).click();
        await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
        await expect(feedback(page, entry.id)).toContainText('Removing user…');
        await expect(row(page, entry.id)).toBeVisible();
        expect((await users(page)).some(user => user.id === entry.id)).toBe(true);
        await page.evaluate(id => removeUser(id), entry.id);
        await expect.poll(() => held.requests.length).toBe(1);
        held.release();
        await expect(row(page, entry.id)).toHaveCount(0);
        expect(writes).toBe(1);
    } finally { held.release(); }
});

test('confirmed removal releases an editor opened on the removed account and leaves other accounts usable', async ({ page }) => {
    const entry = await add(page, 'removed-editor');
    const independent = await add(page, 'remaining-editor');
    await ready(page);
    const held = await gate(page, `/api/users/${entry.id}`, 'DELETE');
    try {
        await row(page, entry.id).getByRole('button', { name: 'Remove', exact: true }).click();
        await page.getByRole('dialog', { name: 'Remove user?', exact: true }).getByRole('button', { name: 'Remove', exact: true }).click();
        await expect.poll(() => held.requests.length).toBe(1);
        await userName(page, entry.id).fill('Draft opened during removal');
        held.release();
        await expect(row(page, entry.id)).toHaveCount(0);
        await expect(userName(page, independent.id)).toBeEnabled();
        await userName(page, independent.id).fill('Independent account remains editable');
        await expect(save(page, independent.id)).toBeEnabled();
        expect(await page.evaluate(() => managedUserEditId)).toBe(String(independent.id));
    } finally { held.release(); }
});

test('a newer creation draft cannot overwrite an unacknowledged initial password', async ({ page }) => {
    await ready(page);
    await createDraft(page, 'credential-a');
    const held = await gate(page, '/api/users', 'POST');
    try {
        await save(page, 'new').click();
        await expect.poll(() => held.requests.length).toBe(1);
        await row(page, 'new').getByLabel('New login name').fill('f65-credential-b');
        await row(page, 'new').getByLabel('New user name').fill('Feature 65 credential-b');
        held.release();
        await expect(page.getByLabel('Login name for f65-credential-a', { exact: true })).toBeVisible();
        await expect(page.getByRole('dialog', { name: 'User added', exact: true })).toBeHidden();
        await expect(row(page, 'new').getByLabel('New login name')).toHaveValue('f65-credential-b');
        await page.evaluate(() => addUser({ preventDefault() {} }));
        expect(held.requests).toHaveLength(1);
        await page.locator('#userAdministrationSummary [data-user-show-credential]').click();
        const dialog = page.getByRole('dialog', { name: 'User added', exact: true });
        await expect(dialog.getByLabel('Initial password')).toHaveValue(held.requests[0].password);
        await dialog.getByRole('button', { name: 'Done', exact: true }).click();
        await save(page, 'new').click();
        await expect(dialog).toBeVisible();
        await expect.poll(() => held.requests.length).toBe(2);
        await expect(dialog.getByLabel('Initial password')).toHaveValue(held.requests[1].password);
        expect(held.requests[1].password).not.toBe(held.requests[0].password);
        expect((await users(page)).filter(entry => entry.username.startsWith('f65-credential-'))).toHaveLength(2);
    } finally { held.release(); }
});

for (const action of ['create', 'update', 'suspend', 'remove']) {
    test(`a lost committed ${action} response recovers its receipt without repeating the operation`, async ({ page }) => {
        const entry = action === 'create' ? null : await add(page, `lost-${action}`);
        await ready(page);
        let writes = 0;
        let attempt;
        let result;
        const path = entry ? `/api/users/${entry.id}` : '/api/users';
        const method = action === 'create' ? 'POST' : action === 'remove' ? 'DELETE' : 'PATCH';
        await page.route(url => url.pathname === path, async route => {
            if (route.request().method() !== method) return route.continue();
            writes++;
            attempt = route.request().postDataJSON();
            const response = await route.fetch();
            result = await response.json();
            await route.abort('failed');
        });
        let checks = 0;
        await page.route('**/api/mutations/*', async route => {
            checks++;
            const response = await route.fetch();
            const body = await response.json();
            expect(body.mutation.id).toBe(attempt.client_mutation_id);
            expect(body.user.id).toBe(result.user.id);
            expect(JSON.stringify(body)).not.toContain('password_hash');
            if (attempt.password) expect(JSON.stringify(body)).not.toContain(attempt.password);
            await route.fulfill({ response });
        });
        if (action === 'create') {
            await createDraft(page, 'lost-create');
            await save(page, 'new').click();
        } else if (action === 'update') {
            await userName(page, entry.id).fill('Recovered account name');
            await save(page, entry.id).click();
        } else if (action === 'suspend') {
            await row(page, entry.id).getByRole('button', { name: 'Suspend', exact: true }).click();
        } else {
            await row(page, entry.id).getByRole('button', { name: 'Remove', exact: true }).click();
            await page.getByRole('dialog', { name: 'Remove user?', exact: true }).getByRole('button', { name: 'Remove', exact: true }).click();
        }
        if (action === 'create') await expect(page.getByRole('dialog', { name: 'User added', exact: true })).toBeVisible();
        else if (action === 'update') await expect(userName(page, entry.id)).toHaveValue('Recovered account name');
        else if (action === 'suspend') await expect(row(page, entry.id).getByRole('button', { name: 'Resume', exact: true })).toBeEnabled();
        else await expect(row(page, entry.id)).toHaveCount(0);
        await expect.poll(() => checks).toBe(1);
        expect(writes).toBe(1);
        if (attempt.password) await assertNoSecret(page, attempt.password);
    });
}

test('unknown creation blocks a new password and deliberate replay uses the identical frozen request', async ({ page }) => {
    await ready(page);
    await missingReceipts(page);
    await createDraft(page, 'replay');
    const attempts = [];
    await page.route(url => url.pathname === '/api/users', async route => {
        if (route.request().method() !== 'POST') return route.continue();
        attempts.push(route.request().postDataJSON());
        const response = await route.fetch();
        if (attempts.length === 1) await route.abort('failed');
        else await route.fulfill({ response });
    });
    await save(page, 'new').click();
    await expect(feedback(page, 'new')).toContainText('Change not confirmed');
    await row(page, 'new').getByLabel('New user name').fill('Newer creation draft');
    await expect(save(page, 'new')).toBeDisabled();
    await page.evaluate(() => addUser({ preventDefault() {} }));
    expect(attempts).toHaveLength(1);
    await assertNoSecret(page, attempts[0].password);
    await recovery(page, 'new', 'replay').click();
    await expect(page.getByLabel('Login name for f65-replay', { exact: true })).toBeVisible();
    await expect(page.getByRole('dialog', { name: 'User added', exact: true })).toBeHidden();
    await expect(row(page, 'new').getByLabel('New user name')).toHaveValue('Newer creation draft');
    await page.locator('#userAdministrationSummary [data-user-show-credential]').click();
    await expect(page.getByRole('dialog', { name: 'User added', exact: true })).toBeVisible();
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toEqual(attempts[0]);
    expect((await users(page)).filter(entry => entry.username === 'f65-replay')).toHaveLength(1);
});

for (const failure of ['generic server error', 'malformed success']) {
    test(`${failure} leaves the account change unconfirmed and sends no automatic replacement`, async ({ page }) => {
        const entry = await add(page, 'unknown-update');
        await ready(page);
        await missingReceipts(page);
        let writes = 0;
        await page.route(url => url.pathname === `/api/users/${entry.id}`, route => {
            if (route.request().method() !== 'PATCH') return route.continue();
            writes++;
            return route.fulfill({ status: failure === 'malformed success' ? 200 : 500, json: {} });
        });
        await userName(page, entry.id).fill('Unconfirmed name');
        await save(page, entry.id).click();
        await expect(feedback(page, entry.id)).toContainText('Change not confirmed');
        await page.evaluate(id => { updateUser(id); setUserSuspended(id, true); }, entry.id);
        await userName(page, entry.id).fill('Newer local draft');
        await expect(save(page, entry.id)).toBeDisabled();
        await page.evaluate(() => loadUsers());
        await expect(feedback(page, entry.id)).toContainText('Change not confirmed');
        await expect(userName(page, entry.id)).toHaveValue('Newer local draft');
        expect(writes).toBe(1);
        expect((await users(page)).find(user => user.id === entry.id).name).toBe(entry.name);
    });
}

test('a concurrent administrator update reports a conflict and preserves the draft for explicit review', async ({ page }) => {
    const entry = await add(page, 'conflict');
    await ready(page);
    await userName(page, entry.id).fill('Local unsaved name');
    expect((await page.request.patch(`/api/users/${entry.id}`, { data: { name: 'Other administrator name' } })).ok()).toBe(true);
    await save(page, entry.id).click();
    await expect(feedback(page, entry.id)).toContainText(/conflict|changed/i);
    expect((await users(page)).find(user => user.id === entry.id).name).toBe('Other administrator name');
    await expect(recovery(page, entry.id, 'resolve')).toBeVisible();
    await recovery(page, entry.id, 'resolve').click();
    await expect(userName(page, entry.id)).toHaveValue('Local unsaved name');
});

test('a held request explains the delay after five seconds without treating waiting as failure', async ({ page }) => {
    const entry = await add(page, 'delayed');
    await ready(page);
    await page.clock.install();
    const held = await gate(page, `/api/users/${entry.id}`, 'PATCH');
    try {
        await row(page, entry.id).getByRole('button', { name: 'Suspend', exact: true }).click();
        await expect.poll(() => held.requests.length).toBe(1);
        await page.clock.fastForward(5_100);
        await expect(feedback(page, entry.id)).toContainText('Still waiting for server confirmation.');
        expect((await users(page)).find(user => user.id === entry.id).suspended).toBe(false);
        expect(held.requests).toHaveLength(1);
        held.release();
        await expect(row(page, entry.id).getByRole('button', { name: 'Resume', exact: true })).toBeEnabled();
    } finally { held.release(); }
});

test('keyboard validation preserves non-secret fields and identifies the rejected login name', async ({ page }) => {
    await ready(page);
    await createDraft(page, 'invalid');
    await row(page, 'new').getByLabel('New login name').fill('   ');
    await save(page, 'new').focus();
    await page.keyboard.press('Enter');
    await expect(feedback(page, 'new')).toContainText(/refused|invalid|username/i);
    await expect(row(page, 'new').getByLabel('New login name')).toHaveValue('   ');
    await expect(row(page, 'new').getByLabel('New user name')).toHaveValue('Feature 65 invalid');
    await expect(row(page, 'new').getByLabel('New login name')).toHaveAttribute('aria-invalid', 'true');
    await recovery(page, 'new', 'resolve').focus();
    await page.keyboard.press('Enter');
    await expect(save(page, 'new')).toBeEnabled();
    await expect(row(page, 'new').getByLabel('New user name')).toHaveValue('Feature 65 invalid');
});

test('older users reads cannot regress acknowledged state or overwrite a newer editor', async ({ page }) => {
    const entry = await add(page, 'old-read');
    await ready(page);
    let release;
    let captured = false;
    await page.route(url => url.pathname === '/api/users', async route => {
        if (route.request().method() !== 'GET') return route.continue();
        const response = await route.fetch();
        captured = true;
        await new Promise(resolve => { release = resolve; });
        await route.fulfill({ response });
    });
    try {
        await page.evaluate(() => { window.__oldUsersRead = loadUsers(); });
        await expect.poll(() => captured).toBe(true);
        await userName(page, entry.id).fill('Canonical newer name');
        await save(page, entry.id).click();
        await expect(row(page, entry.id).getByRole('button', { name: 'Suspend', exact: true })).toBeEnabled();
        await userName(page, entry.id).fill('Unsaved newer draft');
        release();
        await page.evaluate(() => window.__oldUsersRead);
        await expect(userName(page, entry.id)).toHaveValue('Unsaved newer draft');
        await row(page, entry.id).getByRole('button', { name: 'Cancel', exact: true }).click();
        await expect(userName(page, entry.id)).toHaveValue('Canonical newer name');
    } finally { release?.(); }
});

test('closing Settings retains pending feedback and late creation cannot reopen a credential dialog', async ({ page }) => {
    await ready(page);
    await createDraft(page, 'closed');
    const held = await gate(page, '/api/users', 'POST');
    try {
        await save(page, 'new').click();
        await expect.poll(() => held.requests.length).toBe(1);
        await page.locator('#settingsBackButton').click();
        await expect(page.locator('#userAdministrationSummary')).toContainText('Creating user…');
        await page.locator('#accountMenuButton').focus();
        held.release();
        await expect.poll(() => held.delivered()).toBe(1);
        await expect(page.locator('#settingsPage')).toBeHidden();
        await expect(page.getByRole('dialog', { name: 'User added', exact: true })).toBeHidden();
        await expect(page.locator('#accountMenuButton')).toBeFocused();
    } finally { held.release(); }
});

test('authentication reset clears account drafts and fences a held acknowledgement', async ({ page }) => {
    await ready(page);
    await createDraft(page, 'private-draft');
    const held = await gate(page, '/api/users', 'POST', { committed: true });
    try {
        await save(page, 'new').click();
        await expect.poll(() => held.requests.length).toBe(1);
        await page.evaluate(() => resetTagSession());
        expect(await page.evaluate(() => JSON.stringify({ users: managedUsers, draft: managedUserDraft }))).not.toContain('private-draft');
        await expect(page.locator('#userCreatedPassword')).toHaveValue('');
        held.release();
        await expect.poll(() => held.delivered()).toBe(1);
        await expect(page.getByRole('dialog', { name: 'User added', exact: true })).toBeHidden();
        await expect(page.locator('#userAdministrationSummary')).not.toContainText('private-draft');
        expect(await page.evaluate(() => tagMutations.hasPending())).toBe(false);
    } finally { held.release(); }
});

test('administrator denial clears a displayed password and prevents an older account read from restoring private state', async ({ page }) => {
    await ready(page);
    await createDraft(page, 'denial-secret');
    await save(page, 'new').click();
    const dialog = page.getByRole('dialog', { name: 'User added', exact: true });
    await expect(dialog).toBeVisible();
    const secret = await dialog.getByLabel('Initial password').inputValue();
    expect(secret).toMatch(/^[a-f0-9]{32}$/);
    let release;
    let captured = false;
    let reads = 0;
    await page.route(url => url.pathname === '/api/users', async route => {
        if (route.request().method() !== 'GET') return route.continue();
        reads++;
        if (reads > 1) return route.fulfill({ status: 403, json: { error: 'Administrator access required' } });
        const response = await route.fetch();
        captured = true;
        await new Promise(resolve => { release = resolve; });
        await route.fulfill({ response });
    });
    try {
        await page.evaluate(() => { window.__privateUsersRead = loadUsers(); });
        await expect.poll(() => captured).toBe(true);
        await page.evaluate(() => loadUsers());
        await expect(dialog).toBeHidden();
        await expect(page.locator('#userCreatedPassword')).toHaveValue('');
        expect(await page.evaluate(() => JSON.stringify({ users: managedUsers, draft: managedUserDraft }))).not.toContain('denial-secret');
        release();
        await page.evaluate(() => window.__privateUsersRead);
        await expect(dialog).toBeHidden();
        await expect(page.locator('#userCreatedPassword')).toHaveValue('');
        expect(await page.evaluate(() => JSON.stringify({ users: managedUsers, draft: managedUserDraft }))).not.toContain('denial-secret');
        await assertNoSecret(page, secret);
    } finally { release?.(); }
});

test('an actual account switch cannot restore administrator drafts or credential presentation', async ({ page }) => {
    await add(page, 'next-account', { password: 'next-account-password' });
    await ready(page);
    await createDraft(page, 'former-private-draft');
    const held = await gate(page, '/api/users', 'POST', { committed: true });
    try {
        await save(page, 'new').click();
        await expect.poll(() => held.requests.length).toBe(1);
        await page.locator('#settingsBackButton').click();
        await switchAccount(page, 'f65-next-account', 'next-account-password');
        held.release();
        await expect.poll(() => held.delivered()).toBe(1);
        await openSettings(page);
        await expect(page.getByRole('button', { name: 'Users', exact: true })).toHaveCount(0);
        await expect(page.locator('#userCreatedPassword')).toHaveCount(0);
        expect(await page.evaluate(() => tagMutations.hasPending())).toBe(false);
    } finally { held.release(); }
});
