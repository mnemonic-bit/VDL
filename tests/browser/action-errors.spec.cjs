const { test, expect } = require('@playwright/test');
const { reset, seed, refresh, openCurrent, openSettings } = require('./support.cjs');

test.beforeEach(async ({ page }) => reset(page));

async function reject(page, path, message) {
    await page.route(`**${path}`, route => route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: message }),
    }));
}

test('unconfirmed Pause request reports uncertainty and preserves the row', async ({ page }) => {
    await page.request.post('/__test__/hold-downloads');
    try {
        const download = await page.request.post('/api/download', { data: { url: 'https://fixture.invalid/failpause' } });
        const { id } = await download.json();
        await openCurrent(page);
        await reject(page, `/api/suspend/${id}`, 'pause was rejected');
        const row = page.locator(`[data-row-id="${id}"]`);
        await row.getByRole('button', { name: 'Pause download', exact: true }).click();
        await expect(row.locator('[data-download-command-status]')).toContainText('Request not confirmed');
        await expect(row).toBeVisible();
    } finally {
        await page.request.post('/__test__/release-downloads');
    }
});

test('unconfirmed Remove request reports uncertainty and preserves the row', async ({ page }) => {
    await seed(page, { id: 'failremove', status: 'downloading', progress: '25%' });
    await refresh(page);
    await openCurrent(page);
    await reject(page, '/api/remove/failremove', 'remove was rejected');
    const row = page.locator('[data-row-id="failremove"]');
    await row.getByRole('button', { name: 'More actions' }).click();
    page.once('dialog', dialog => dialog.accept());
    await row.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(row.locator('[data-removal-status]')).toContainText('Removal not confirmed');
    await expect(row).toBeVisible();
});

test('unconfirmed Continue request reports uncertainty and preserves the row', async ({ page }) => {
    await seed(page, { id: 'failcontinue', status: 'cancelled', progress: 'Stopped' });
    await refresh(page);
    await openCurrent(page);
    await reject(page, '/api/resume/failcontinue', 'continue was rejected');
    const row = page.locator('[data-row-id="failcontinue"]');
    await row.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(row.locator('[data-download-command-status]')).toContainText('Request not confirmed');
    await expect(row).toBeVisible();
});

test('unconfirmed Delete request retains the row and reports uncertainty', async ({ page }) => {
    await seed(page, { id: 'faildelete', status: 'finished', file: true });
    await refresh(page);
    await reject(page, '/api/remove/faildelete', 'delete was rejected');
    const row = page.locator('[data-row-id="faildelete"]');
    await expect(row).not.toHaveClass(/item-fade-in/);
    await row.locator('.kebab-btn').click();
    await row.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(row).toBeVisible();
    await expect(row.locator('[data-removal-status]')).toContainText('Removal not confirmed');
    await expect(row).not.toHaveClass(/item-fade-out/);
});

test('unconfirmed Retry reports uncertainty and preserves the attempt', async ({ page }) => {
    await seed(page, { id: 'failreload', status: 'error', progress: 'fixture error' });
    await page.locator('#accountMenuButton').click();
    await page.locator('#attemptHistoryButton').click();
    await reject(page, '/api/retry/failreload', 'retry was rejected');
    const row = page.locator('.attempt-row').filter({ hasText: 'fixture error' });
    await row.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(row.locator('[data-download-command-status]')).toContainText('Request not confirmed');
    await expect(row).toBeVisible();
});

test('unconfirmed Clear reports uncertainty and preserves History', async ({ page }) => {
    await seed(page, { id: 'failclear', status: 'finished', file: true });
    await openSettings(page);
    await refresh(page);
    await reject(page, '/api/clear', 'clear was rejected');
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: 'Clear History', exact: true }).click();
    await expect(page.locator('[data-bulk-clear-status="history"]')).toContainText('Clear request not confirmed');
    await page.getByRole('button', { name: 'Back to videos', exact: true }).click();
    await expect(page.locator('[data-row-id="failclear"]')).toBeVisible();
});
