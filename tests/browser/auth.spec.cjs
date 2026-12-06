const { test, expect } = require('@playwright/test');
const { reset, openSettings } = require('./support.cjs');

test('private content redirects to sign in and accepts a valid account', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();

    await page.getByLabel('Username').fill('admin');
    await page.getByLabel('Password').fill('browser-test-password');
    await page.getByRole('button', { name: 'Sign in' }).click();

    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByText('Video Download Helper')).toBeVisible();
});

test('account menu signs the current user out', async ({ page }) => {
    await reset(page);
    await page.locator('#accountMenuButton').click();
    await page.getByRole('menuitem', { name: 'Sign out' }).click();

    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
});

test('sign-in announces a pending keyboard submit and sends the fields once', async ({ page }) => {
    const submissions = [];
    await page.route('**/login', async route => {
        if (route.request().method() !== 'POST') return route.continue();
        submissions.push(new URLSearchParams(route.request().postData()));
        // A no-content navigation leaves the submitting document available.
        await route.fulfill({ status: 204 });
    });
    await page.goto('/login');
    await page.getByLabel('Username').fill('admin');
    const password = page.getByLabel('Password');
    await password.fill('browser-test-password');
    await password.press('Enter');
    await expect(page.getByRole('status')).toHaveText('Signing in…');
    const repeatAdmitted = await page.locator('.auth-form').evaluate(form =>
        form.dispatchEvent(new Event('submit', { cancelable: true })));
    expect(repeatAdmitted).toBe(false);
    await expect.poll(() => submissions.length).toBe(1);
    expect(submissions[0].get('username')).toBe('admin');
    expect(submissions[0].get('password')).toBe('browser-test-password');
});

test.describe('native form fallback', () => {
    test.use({ javaScriptEnabled: false });

    test('keyboard sign-in and sign-out work with scripts disabled', async ({ page }) => {
        await page.goto('/login');
        await page.getByLabel('Username').fill('admin');
        const password = page.getByLabel('Password');
        await password.fill('browser-test-password');
        await password.press('Enter');
        await expect(page).toHaveURL(/\/$/);
        await page.getByRole('button', { name: 'Sign out' }).press('Enter');
        await expect(page).toHaveURL(/\/login$/);
    });
});

test('unconfirmed sign-out clears the page and offers a session check', async ({ page }) => {
    await reset(page);
    let logoutRequests = 0;
    await page.route('**/logout', async route => {
        logoutRequests++;
        await route.fulfill({ status: 204 });
    });
    await page.locator('#accountMenuButton').click();
    await page.getByRole('menuitem', { name: 'Sign out' }).click();
    await expect(page.locator('#sessionNoticeStatus')).toHaveText('Signing out…');
    await page.locator('.logout-form').evaluate(form => form.requestSubmit());
    await expect(page.locator('#accountMenuButton')).toBeHidden();
    const check = page.getByRole('link', { name: 'Check session' });
    await expect(check).toBeVisible({ timeout: 8000 });
    expect(logoutRequests).toBe(1);
    await check.click();
    await expect(page.locator('#accountMenuButton')).toBeVisible();
});

test('session replacement reloads an older page under the current account', async ({ page, browser }) => {
    await reset(page);
    const context = page.context();
    const created = await context.request.post('/api/users', { data: {
        username: 'replacement-user', password: 'replacement-password', role: 'normal',
    } });
    expect(created.ok()).toBe(true);
    const replacement = await browser.newContext({ baseURL: new URL(page.url()).origin });
    try {
        const signedIn = await replacement.request.post('/login', { form: {
            username: 'replacement-user', password: 'replacement-password',
        }, maxRedirects: 0 });
        expect(signedIn.status()).toBe(302);
        await context.addCookies(await replacement.cookies());
    } finally {
        await replacement.close();
    }
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page.locator('#currentUsername')).toHaveText('replacement-user');
});

test('the last administrator cannot be changed to a normal user', async ({ page }) => {
    await reset(page);
    await openSettings(page);
    await page.getByRole('button', { name: 'Users' }).click();

    const adminRow = page.locator('.user-row').filter({
        has: page.getByLabel('Login name for admin'),
    });
    const roleSelect = adminRow.getByLabel('Role for admin');
    await expect(roleSelect).toBeDisabled();
    await expect(roleSelect).toHaveValue('admin');
    await expect(roleSelect.locator('..')).toHaveAttribute(
        'title',
        'You cannot change the role of the last administrator on the system',
    );

    const backupId = await page.evaluate(async () => {
        const response = await fetch('/api/users', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                username: 'backup-admin',
                name: 'Backup Admin',
                password: 'backup-password',
                role: 'admin',
            }),
        });
        return (await response.json()).id;
    });
    await page.evaluate(() => loadUsers());
    await expect(roleSelect).toBeEnabled();
    await expect(roleSelect.locator('..')).not.toHaveAttribute('title');

    await page.evaluate(async userId => {
        await fetch(`/api/users/${userId}`, { method: 'DELETE' });
        await loadUsers();
    }, backupId);
    await expect(roleSelect).toBeDisabled();
    await expect(roleSelect).toHaveValue('admin');
});

test('administrator can add, edit, suspend, and remove a user from the table', async ({ page }) => {
    await reset(page);
    await openSettings(page);
    await page.getByRole('button', { name: 'Users' }).click();

    const newRow = page.locator('.user-row-new');
    await newRow.getByLabel('New login name').fill('browser-user');
    const lockedRow = page.locator('.user-row').first();
    await expect(lockedRow.getByLabel(/Login name for/)).toBeDisabled();
    await expect(lockedRow).toHaveAttribute(
        'title',
        'Save or cancel the current user changes before editing another user',
    );
    await expect(newRow).not.toHaveAttribute('title');
    await newRow.getByLabel('New user name').fill('Browser User');
    await newRow.getByRole('button', { name: 'Save' }).click();

    const createdDialog = page.getByRole('dialog', { name: 'User added' });
    await expect(createdDialog).toBeVisible();
    await expect(createdDialog.getByLabel('Initial password')).toHaveValue(/[0-9a-f]{32}/);
    await createdDialog.getByRole('button', { name: 'Done' }).click();

    const row = page.locator('.user-row').filter({
        has: page.getByLabel('Login name for browser-user'),
    });
    await expect(row).toBeVisible();
    await row.getByLabel('Name for browser-user', { exact: true }).fill('Changed Name');
    await expect(newRow).toHaveAttribute(
        'title',
        'Save or cancel the current user changes before editing another user',
    );
    await expect(row.getByRole('button', { name: 'Save' }).locator('use')).toHaveAttribute('href', '#i-check');
    await row.getByRole('button', { name: 'Cancel' }).click();
    await expect(row.getByLabel('Name for browser-user', { exact: true })).toHaveValue('Browser User');

    await row.getByLabel('Name for browser-user', { exact: true }).fill('Changed Name');
    await row.getByRole('button', { name: 'Save' }).click();
    await expect(row.getByLabel('Name for browser-user', { exact: true })).toHaveValue('Changed Name');
    await row.getByRole('button', { name: 'Suspend' }).click();
    await expect(row.getByRole('button', { name: 'Resume' })).toBeVisible();

    await row.getByRole('button', { name: 'Remove' }).click();
    const removeDialog = page.getByRole('dialog', { name: 'Remove user?' });
    await expect(removeDialog).toContainText('Changed Name');
    await removeDialog.getByRole('button', { name: 'Remove' }).click();
    await expect(row).toHaveCount(0);
});
