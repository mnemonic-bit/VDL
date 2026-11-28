const { test, expect } = require('@playwright/test');
const { reset, openCurrent, openNewDownload } = require('./support.cjs');
const { downloadAcceptance, downloadRejection } = require('./submission-support.cjs');

test.beforeEach(async ({ page }) => reset(page));

test('Download control has rounded trailing corners, leading icon, and SVG favicon', async ({ page }) => {
    await expect(page.locator('#newDownloadDialog')).toBeHidden();
    await expect(page.getByRole('heading', { name: 'Download History' })).toHaveCount(0);
    await openNewDownload(page);
    await expect(page.getByRole('heading', { name: 'New download' })).toBeVisible();
    await expect(page.locator('#urlInput')).toHaveAccessibleName('Download URL');
    const button = page.locator('#downloadForm button[type=submit]');
    await expect(button.locator('use')).toHaveAttribute('href', '#i-download');
    expect(await button.evaluate(el => getComputedStyle(el).borderTopRightRadius)).not.toBe('0px');
    await expect(page.locator('link[rel=icon]')).toHaveAttribute('href', /svg/);
});

test('Enter submits and clears the URL locally without opening Current Downloads', async ({ page }) => {
    let submitted;
    let submissions = 0;
    await page.route('**/api/download', async route => {
        submitted = route.request().postDataJSON();
        submissions += 1;
        await route.fulfill({ status: 202, json: downloadAcceptance(submitted, 'form0001') });
    });
    await openNewDownload(page);
    await page.locator('#urlInput').fill('https://fixture.invalid/enter');
    await expect(page.locator('#downloadSubmit')).toBeEnabled();
    await page.locator('#urlInput').press('Enter');
    await expect(page.locator('#urlInput')).toHaveValue('');
    await expect(page.locator('#newDownloadDialog')).toBeHidden();
    await expect(page.locator('#currentDownloadsDrawer')).toBeHidden();
    await expect.poll(() => submitted?.url).toBe('https://fixture.invalid/enter');
    expect(submissions).toBe(1);
    await openNewDownload(page);
    await expect(page.locator('#downloadSubmit')).toBeDisabled();
    await expect(page.locator('#optionsSpinner')).toBeHidden();
});

for (const mode of ['immediate', 'delayed', 'queued']) {
    test(`pasted URL closes the dialog on admission with ${mode} acceptance`, async ({ page }) => {
        const delayed = mode === 'delayed';
        const queued = mode === 'queued';
        const url = 'https://fixture.invalid/pasted-download';
        let pendingDownload;
        let submissions = 0;
        await page.request.post('/__test__/hold-downloads');
        if (queued) {
            await page.request.post('/__test__/preferences', { data: { max_concurrent: '1' } });
            const first = await page.request.post('/api/download', {
                data: { url: 'https://fixture.invalid/running-first' },
            });
            expect(first.ok()).toBe(true);
        }
        await page.route('**/api/download', async route => {
            submissions += 1;
            const response = await route.fetch();
            if (delayed) {
                pendingDownload = () => route.fulfill({ response });
            } else {
                await route.fulfill({ response });
            }
        });
        try {
            await openNewDownload(page);
            await page.evaluate(value => navigator.clipboard.writeText(value), url);
            await page.locator('#urlInput').press('Control+v');
            await expect(page.locator('#urlInput')).toHaveValue(url);
            await expect(page.locator('#downloadSubmit')).toBeEnabled();
            const acknowledgement = page.waitForResponse(response => new URL(response.url()).pathname === '/api/download');
            await page.locator('#downloadSubmit').click();
            if (delayed) {
                await expect.poll(() => Boolean(pendingDownload)).toBe(true);
                await expect(page.locator('#newDownloadDialog')).toBeHidden();
                await expect(page.locator('#currentDownloadsDrawer')).toBeHidden();
                await pendingDownload();
            }
            expect((await acknowledgement).status()).toBe(202);
            await expect(page.locator('#currentBadge')).toHaveText(queued ? '2' : '1');
            await expect(page.locator('#newDownloadDialog')).toBeHidden();
            await expect(page.locator('#currentDownloadsDrawer')).toBeHidden();
            const current = await (await page.request.get('/api/current-downloads')).json();
            expect(current).toHaveLength(queued ? 2 : 1);
            const accepted = current.find(row => row.url === url);
            expect(accepted).toBeTruthy();
            if (queued) {
                await expect.poll(async () => {
                    const active = await (await page.request.get('/api/current-downloads')).json();
                    return active.find(row => row.id === accepted.id)?.progress;
                }).toBe('Waiting for a download slot');
            }
            expect(submissions).toBe(1);
            await page.request.post('/__test__/release-downloads');
            await expect(page.locator('#historyList')).toContainText('pasted-download');
        } finally {
            await page.request.post('/__test__/release-downloads');
        }
    });
}

test('empty History points new users back to the download field', async ({ page }) => {
    await expect(page.locator('#historyEmptyTitle')).toHaveText('No downloads yet');
    await expect(page.locator('#historyEmptyMessage')).toContainText('Add a video URL');
    await page.locator('#historyEmptyAction').click();
    await expect(page.locator('#newDownloadDialog')).toBeVisible();
    await expect(page.locator('#urlInput')).toBeFocused();
});

test('Ctrl-V outside editable controls opens New download and pastes any clipboard text', async ({ page }) => {
    await page.evaluate(() => navigator.clipboard.writeText('not necessarily a URL'));
    await page.locator('.app-title').click();
    await page.keyboard.press('Control+v');
    await expect(page.locator('#newDownloadDialog')).toBeVisible();
    await expect(page.locator('#urlInput')).toHaveValue('not necessarily a URL');
});

test('Escape closes New download without discarding its draft', async ({ page }) => {
    const url = 'https://fixture.invalid/draft';
    await openNewDownload(page);
    await page.locator('#urlInput').fill(url);
    await page.keyboard.press('Escape');
    await expect(page.locator('#newDownloadDialog')).toBeHidden();

    await openNewDownload(page);
    await expect(page.locator('#urlInput')).toHaveValue(url);
});

test('rejected submission retains the form values for recovery from Current Downloads', async ({ page }) => {
    await page.route('**/api/download', route => route.fulfill({
        status: 400,
        json: downloadRejection(route.request().postDataJSON(), 'fixture rejected the request'),
    }));
    await openNewDownload(page);
    await page.locator('#urlInput').fill('https://fixture.invalid/rejected');
    await expect(page.locator('#optionsQualitySelect')).toBeEnabled({ timeout: 3000 });
    await page.locator('#optionsQualitySelect').selectOption('bestvideo[height<=360]+bestaudio/best');
    await page.locator('#optionsContainerSelect').selectOption('mp4');
    await page.locator('#optionsFilename').fill('keep-this-name');
    await page.locator('#downloadForm button[type=submit]').click();
    await expect(page.locator('#newDownloadDialog')).toBeHidden();
    await openCurrent(page);
    const rejected = page.locator('#activeList [data-submission-state="rejected"]');
    await expect(rejected).toContainText('fixture rejected the request');
    await rejected.getByRole('button', { name: 'Use submitted input', exact: true }).click();
    await expect(page.locator('#urlInput')).toHaveValue('https://fixture.invalid/rejected');
    await expect(page.locator('#optionsQualitySelect')).toHaveValue('bestvideo[height<=360]+bestaudio/best');
    await expect(page.locator('#optionsContainerSelect')).toHaveValue('mp4');
    await expect(page.locator('#optionsFilename')).toHaveValue('keep-this-name');
    await expect(page.locator('#newDownloadDialog')).toBeVisible();
    await expect(page.locator('#downloadSubmit')).toBeEnabled();
    await expect(page.locator('#optionsContent')).toHaveAttribute('data-state', 'ready');
});

test('a pending submission preserves selections and blocks repeated Enter and clicks', async ({ page }) => {
    let pendingDownload;
    let submissions = 0;
    await page.route('**/api/download', route => {
        submissions += 1;
        pendingDownload = route;
    });
    await openNewDownload(page);
    await page.locator('#urlInput').fill('https://fixture.invalid/submit-once');
    await expect(page.locator('#downloadSubmit')).toBeEnabled();
    await page.locator('#optionsQualitySelect').selectOption('bestvideo[height<=360]+bestaudio/best');
    await page.locator('#optionsFilename').fill('chosen-name');
    await page.locator('#downloadSubmit').click();
    await expect.poll(() => Boolean(pendingDownload)).toBe(true);
    await expect(page.locator('#newDownloadDialog')).toBeHidden();
    expect(pendingDownload.request().postDataJSON()).toMatchObject({
        format: 'bestvideo[height<=360]+bestaudio/best',
        filename: 'chosen-name',
    });
    await page.evaluate(() => { startDownload(); document.getElementById('downloadSubmit').click(); });
    expect(submissions).toBe(1);
    await pendingDownload.fulfill({ status: 400, json: downloadRejection(pendingDownload.request().postDataJSON(), 'Try again') });
    await openCurrent(page);
    const rejected = page.locator('#activeList [data-submission-state="rejected"]');
    await expect(rejected).toContainText('Try again');
    await rejected.getByRole('button', { name: 'Use submitted input', exact: true }).click();
    await expect(page.locator('#downloadSubmit')).toBeEnabled();
    await expect(page.locator('#optionsFilename')).toHaveValue('chosen-name');
    await expect(page.locator('#newDownloadDialog')).toBeVisible();
    await expect(page.locator('#urlInput')).toHaveValue('https://fixture.invalid/submit-once');
    await expect(page.locator('#optionsQualitySelect')).toHaveValue('bestvideo[height<=360]+bestaudio/best');
});

test('an invalid URL keeps the dialog open without submitting', async ({ page }) => {
    let submissions = 0;
    await page.route('**/api/download', route => {
        submissions += 1;
        return route.fulfill({ json: { id: 'unexpected' } });
    });
    await openNewDownload(page);
    await page.locator('#urlInput').fill('not-a-url');
    await expect(page.locator('#downloadSubmit')).toBeEnabled();
    await page.locator('#downloadSubmit').click();
    expect(await page.locator('#urlInput').evaluate(input => input.validity.typeMismatch)).toBe(true);
    await expect(page.locator('#newDownloadDialog')).toBeVisible();
    await expect(page.locator('#urlInput')).toHaveValue('not-a-url');
    expect(submissions).toBe(0);
});

test('editing a new draft while the prior submission is pending preserves the newer URL', async ({ page }) => {
    let pendingDownload;
    let submissions = 0;
    await page.route('**/api/download', route => {
        submissions += 1;
        pendingDownload = route;
    });
    await openNewDownload(page);
    await page.locator('#urlInput').fill('https://fixture.invalid/accepted');
    await expect(page.locator('#downloadSubmit')).toBeEnabled();
    await page.locator('#downloadSubmit').click();
    await expect.poll(() => Boolean(pendingDownload)).toBe(true);
    await openNewDownload(page);
    await page.locator('#urlInput').fill('https://fixture.invalid/new-draft');
    await expect(page.locator('#optionsFilename')).toHaveAttribute('placeholder', /new-draft/);
    await expect(page.locator('#downloadSubmit')).toBeEnabled();
    expect(submissions).toBe(1);
    await pendingDownload.fulfill({ status: 202, json: downloadAcceptance(pendingDownload.request().postDataJSON(), 'accepted') });
    await expect(page.locator('#activeList [data-download-id="accepted"]')).toHaveAttribute('data-submission-state', 'accepted');
    await expect(page.locator('#downloadSubmit')).toBeEnabled();
    await expect(page.locator('#urlInput')).toHaveValue('https://fixture.invalid/new-draft');
    await expect(page.locator('#newDownloadDialog')).toBeVisible();
});

test('delayed acceptance preserves a reopened dialog even with the same URL', async ({ page }) => {
    let pendingDownload;
    await page.route('**/api/download', route => { pendingDownload = route; });
    await openNewDownload(page);
    await page.locator('#urlInput').fill('https://fixture.invalid/reopened');
    await expect(page.locator('#downloadSubmit')).toBeEnabled();
    await page.locator('#downloadSubmit').click();
    await expect.poll(() => Boolean(pendingDownload)).toBe(true);
    await expect(page.locator('#newDownloadDialog')).toBeHidden();
    await openNewDownload(page);
    await page.locator('#urlInput').fill('https://fixture.invalid/reopened');
    await expect(page.locator('#downloadSubmit')).toBeEnabled();
    await pendingDownload.fulfill({ status: 202, json: downloadAcceptance(pendingDownload.request().postDataJSON(), 'older-submission') });
    await expect(page.locator('#activeList [data-download-id="older-submission"]')).toHaveAttribute('data-submission-state', 'accepted');
    await expect(page.locator('#downloadSubmit')).toBeEnabled();
    await expect(page.locator('#newDownloadDialog')).toBeVisible();
    await expect(page.locator('#urlInput')).toHaveValue('https://fixture.invalid/reopened');
});

test('Enter from the ready filename field submits the selected name', async ({ page }) => {
    let payload;
    await page.route('**/api/download', route => {
        payload = route.request().postDataJSON();
        return route.fulfill({ status: 202, json: downloadAcceptance(payload, 'filename-enter') });
    });
    await openNewDownload(page);
    await page.locator('#urlInput').fill('https://fixture.invalid/filename-enter');
    await page.locator('#optionsFilename').fill('keyboard-name');
    await page.locator('#optionsFilename').press('Enter');
    await expect(page.locator('#newDownloadDialog')).toBeHidden();
    await expect.poll(() => payload?.filename).toBe('keyboard-name');
});
