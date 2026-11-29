const { test, expect } = require('@playwright/test');
const { reset, seed, refresh, openCurrent, closeCurrent, openNewDownload } = require('./support.cjs');

const waiting = 'Waiting for a download slot';
const rowFor = (page, id) => page.locator(`#activeList [data-row-id="${id}"]`);
const disclosure = row => row.getByRole('button', { name: /^(Expand|Collapse) / });
const status = row => row.locator('.download-worker-status');

async function holdDownloads(page) {
    expect((await page.request.post('/__test__/hold-downloads')).ok()).toBe(true);
}

async function submitUrl(page, url, options = {}) {
    const response = await page.request.post('/api/download', { data: { url, ...options } });
    expect(response.ok()).toBe(true);
    return (await response.json()).id;
}

test.beforeEach(async ({ page }) => reset(page));
test.setTimeout(20_000);

test.afterEach(async ({ page }) => {
    await page.request.post('/__test__/release-downloads');
});

test('per-host queue defaults follow admission and manual choices survive live updates', async ({ page }) => {
    expect((await page.request.post('/api/preferences', {
        data: { max_concurrent: 4, max_concurrent_per_host: 1 },
    })).ok()).toBe(true);
    await holdDownloads(page);
    const admitted = rowFor(page, await submitUrl(page, 'https://fixture.invalid/admitted', { title: 'Admitted' }));
    const queued = rowFor(page, await submitUrl(page, 'https://fixture.invalid/queued', { title: 'Queued' }));
    const manualId = await submitUrl(page, 'https://fixture.invalid/manual', { title: 'Manual' });
    const manual = rowFor(page, manualId);

    await openCurrent(page);
    await expect(admitted.locator('.download-summary-row')).toContainText('Waiting for media');
    await expect(disclosure(admitted)).toHaveAttribute('aria-expanded', 'true');
    await expect(disclosure(queued)).toHaveAttribute('aria-expanded', 'false');
    await expect(status(queued)).toBeVisible();
    await expect(status(queued)).toHaveText(waiting);
    await expect(queued.locator('.item-title')).toHaveText('Queued');
    await expect(disclosure(manual)).toHaveAttribute('aria-expanded', 'false');

    await page.reload();
    await openCurrent(page);
    await expect(disclosure(admitted)).toHaveAttribute('aria-expanded', 'true');
    await expect(disclosure(queued)).toHaveAttribute('aria-expanded', 'false');
    await expect(status(queued)).toBeVisible();
    await expect(status(queued)).toHaveText(waiting);
    await expect(queued.locator('.item-title')).toHaveText('Queued');
    await expect(disclosure(manual)).toHaveAttribute('aria-expanded', 'false');
    await disclosure(manual).click();
    await expect(disclosure(manual)).toHaveAttribute('aria-expanded', 'true');
    await disclosure(manual).click();
    await expect(disclosure(manual)).toHaveAttribute('aria-expanded', 'false');

    // Admit both waiting jobs while each fake worker continues to hold its slot.
    expect((await page.request.post('/api/preferences', { data: { max_concurrent_per_host: 3 } })).ok()).toBe(true);
    await expect(status(queued)).toHaveText('Starting');
    await expect(disclosure(queued)).toHaveAttribute('aria-expanded', 'true');
    await expect(status(manual)).toHaveText('Starting');
    await expect(disclosure(manual)).toHaveAttribute('aria-expanded', 'false');
    await expect(disclosure(manual)).toBeFocused();

    await seed(page, { id: manualId, status: 'downloading', progress: '25%', downloaded_bytes: 25, total_bytes: 100 });
    await expect(status(manual)).toHaveText('Downloading');
    await expect(disclosure(manual)).toHaveAttribute('aria-expanded', 'false');
    await expect(disclosure(manual)).toBeFocused();
    await closeCurrent(page);
    await openCurrent(page);
    await expect(disclosure(manual)).toHaveAttribute('aria-expanded', 'false');

    await page.reload();
    await openCurrent(page);
    await expect(disclosure(manual)).toHaveAttribute('aria-expanded', 'true');
    await expect(manual.locator('.download-summary-row')).toContainText('Downloaded: 25%');
});

test('independent pointer and keyboard toggles keep long titles and actions on one line', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    const title = 'A long download title '.repeat(15).trim();
    await seed(page, { id: 'long-title', status: 'downloading', title, requested_format: 'best' });
    const url = 'https://fixture.invalid/no-title';
    await seed(page, { id: 'source-fallback', status: 'cancelled', url });
    await seed(page, { id: 'filename-fallback', status: 'cancelled', file: true, name: 'fallback.mp4' });
    await openCurrent(page);
    const first = rowFor(page, 'long-title');
    const firstButton = disclosure(first);
    const second = rowFor(page, 'source-fallback');
    const secondButton = disclosure(second);
    const details = first.getByText('Requested format:', { exact: true });
    const arrow = firstButton.locator('svg');
    await expect(firstButton).toHaveAccessibleName(`Collapse ${title}`);
    await expect(secondButton).toHaveAccessibleName(`Collapse ${url}`);
    await expect(disclosure(rowFor(page, 'filename-fallback'))).toHaveAccessibleName('Collapse fallback.mp4');
    await expect(first.locator('.current-download-details')).toHaveAttribute('id', await firstButton.getAttribute('aria-controls'));
    await expect(details).toBeVisible();
    await expect(arrow).toHaveCSS('transform', 'none');

    await firstButton.click();
    await expect(firstButton).toBeFocused();
    await expect(firstButton).toHaveAccessibleName(`Expand ${title}`);
    await expect(firstButton).toHaveAttribute('aria-expanded', 'false');
    await expect(secondButton).toHaveAttribute('aria-expanded', 'true');
    await expect(details).toBeHidden();
    await expect(arrow).toHaveCSS('transform', 'matrix(0, -1, 1, 0, 0, 0)');

    const line = [
        firstButton, first.locator('.item-title'), status(first),
        first.getByRole('button', { name: 'Stop', exact: true }),
        first.getByRole('button', { name: 'More actions' }),
    ];
    const bounds = await first.boundingBox();
    const boxes = await Promise.all(line.map(element => element.boundingBox()));
    for (const box of boxes) {
        expect(box.x).toBeGreaterThanOrEqual(bounds.x);
        expect(box.x + box.width).toBeLessThanOrEqual(bounds.x + bounds.width + 1);
        expect(Math.abs(box.y + box.height / 2 - boxes[0].y - boxes[0].height / 2)).toBeLessThanOrEqual(2);
    }
    const labelTruncates = await first.locator('.item-title').evaluate(element => element.scrollWidth > element.clientWidth);
    expect(labelTruncates).toBe(true);

    await secondButton.press('Enter');
    await expect(secondButton).toBeFocused();
    await expect(secondButton).toHaveAttribute('aria-expanded', 'false');
    await expect(firstButton).toHaveAttribute('aria-expanded', 'false');
    await firstButton.press('Space');
    await expect(firstButton).toBeFocused();
    await expect(firstButton).toHaveAttribute('aria-expanded', 'true');
    await expect(details).toBeVisible();
    await expect(secondButton).toHaveAttribute('aria-expanded', 'false');
});

test('Current rows omit favorite and tag controls while Library retains their saved values', async ({ page }) => {
    const id = 'saved-current-metadata';
    await seed(page, { id, title: 'Saved metadata', status: 'cancelled' });
    expect((await page.request.post(`/api/favorite/${id}`, { data: { favorite: true } })).ok()).toBe(true);
    expect((await page.request.post(`/api/tags/${id}`, { data: { tag: 'Saved tag' } })).ok()).toBe(true);
    await openCurrent(page);
    const current = rowFor(page, id);
    await expect(disclosure(current)).toHaveAttribute('aria-expanded', 'true');
    const editors = current.locator('.favorite-toggle, .tag-editor-shell, .tag-entry-input, .tag-chip');
    await expect(editors).toHaveCount(0);
    await disclosure(current).click();
    await expect(disclosure(current)).toHaveAttribute('aria-expanded', 'false');
    await expect(editors).toHaveCount(0);
    await expect(current.getByText(/Add tags?/)).toHaveCount(0);
    await closeCurrent(page);

    await seed(page, { id, status: 'finished' });
    const card = page.locator(`#historyList [data-row-id="${id}"]`);
    await expect(card).toBeVisible();
    await expect(card).not.toHaveClass(/item-fade-in/);
    await card.locator('.kebab-btn').click();
    await card.getByRole('button', { name: 'Info', exact: true }).click();
    const info = card.locator('.history-info-popover');
    const star = info.locator('.favorite-toggle-inline');
    await expect(star).toHaveAttribute('aria-pressed', 'true');
    await expect(info.locator('.tag-chip')).toHaveText('Saved tag');
    await star.click();
    await expect(star).toHaveAttribute('aria-pressed', 'false');
    await info.getByText('Saved tag', { exact: true }).click();
    await info.locator('.tag-entry-input').fill('Another tag');
    await info.locator('.tag-entry-input').press('Enter');
    await expect(info.locator('[data-remove-tag="Another tag"]')).toBeVisible();

    await seed(page, { id, status: 'cancelled' });
    await openCurrent(page);
    await expect(disclosure(current)).toHaveAttribute('aria-expanded', 'true');
    await disclosure(current).click();
    await expect(disclosure(current)).toHaveAttribute('aria-expanded', 'false');
    // A page reload would clear manual choices independently of the account reset.
    await page.evaluate(() => resetTagSession());
    await expect(current).toHaveCount(0);
    await refresh(page);
    await expect(disclosure(current)).toHaveAttribute('aria-expanded', 'true');
});

test('a collapsed queue row keeps Stop feedback and recovery available', async ({ page }) => {
    expect((await page.request.post('/api/preferences', { data: { max_concurrent: 1 } })).ok()).toBe(true);
    await holdDownloads(page);
    await submitUrl(page, 'https://fixture.invalid/held-worker');
    const id = await submitUrl(page, 'https://fixture.invalid/stop-queued');
    const row = rowFor(page, id);
    await openCurrent(page);
    await expect(disclosure(row)).toHaveAttribute('aria-expanded', 'false');

    let release;
    const attempts = [];
    await page.route(`**/api/stop/${id}`, async route => {
        attempts.push(route.request().postDataJSON());
        if (attempts.length > 1) return route.continue();
        await new Promise(resolve => { release = resolve; });
        return route.fulfill({ status: 500, json: {} });
    });
    await row.getByRole('button', { name: 'Stop', exact: true }).click();
    const feedback = row.locator('.current-download-feedback-toggle');
    await expect(feedback).toBeVisible();
    await expect(feedback).toContainText('Stopping');
    await expect(disclosure(row)).toHaveAttribute('aria-expanded', 'false');
    await expect.poll(() => Boolean(release)).toBe(true);
    release();
    await expect(feedback).toContainText('Request not confirmed');
    await feedback.click();
    const recover = row.getByRole('button', { name: 'Recover request', exact: true });
    await expect(recover).toBeVisible();
    await expect(disclosure(row)).toHaveAttribute('aria-expanded', 'false');
    await recover.click();
    await expect(status(row)).toHaveText('Cancelled');
    await expect(row.getByRole('button', { name: 'Continue', exact: true })).toBeVisible();
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toEqual(attempts[0]);
});

for (const firstSignal of ['receipt', 'collection']) {
    test(`submission disclosure survives confirmation when the ${firstSignal} arrives first`, async ({ page }) => {
        await holdDownloads(page);
        await page.route('**/api/events', route => route.abort());
        await page.reload();
        await expect.poll(() => page.evaluate(() => tagCapabilities?.actions?.includes('download.submit'))).toBe(true);
        await openNewDownload(page);
        await page.locator('#urlInput').fill('https://fixture.invalid/held-submission');
        await page.locator('#optionsFilename').fill('custom-download-name');

        let release;
        let accepted;
        await page.route('**/api/mutations/*', route => route.fulfill({ status: 404, json: { final: false } }));
        await page.route('**/api/download', async route => {
            const response = await route.fetch();
            expect(response.status()).toBe(202);
            accepted = await response.json();
            await new Promise(resolve => { release = resolve; });
            if (firstSignal === 'receipt') return route.abort('failed');
            return route.fulfill({ response });
        });
        await page.locator('#downloadSubmit').click();
        await expect(page.locator('#newDownloadDialog')).toBeHidden();
        await openCurrent(page);
        const pending = page.locator('#activeList [data-submission-state]');
        const pendingStatus = pending.getByRole('status');
        const option = pending.getByText('custom-download-name', { exact: false });
        await expect(disclosure(pending)).toHaveAttribute('aria-expanded', 'true');
        await expect(option).toBeVisible();
        await expect(pendingStatus).toHaveText(/Waiting for server confirmation/);
        await disclosure(pending).click();
        await expect(option).toBeHidden();
        await expect(pendingStatus).toBeVisible();
        await expect(pendingStatus).not.toContainText(waiting);
        await expect.poll(() => Boolean(release)).toBe(true);
        const canonical = rowFor(page, accepted.id);

        if (firstSignal === 'receipt') {
            const automaticCheck = page.waitForResponse(response => response.url().includes('/api/mutations/'));
            release();
            await expect(pendingStatus).toHaveText('Unconfirmed');
            await (await automaticCheck).finished();
            await expect(disclosure(pending)).toHaveAttribute('aria-expanded', 'false');
            await page.setViewportSize({ width: 320, height: 720 });
            const recovery = pending.getByRole('button', { name: 'Submission recovery actions', exact: true });
            await recovery.click();
            await expect(pending.getByText(/Download request not confirmed/)).toBeVisible();
            await expect(pending.getByRole('button', { name: 'Recover request', exact: true })).toBeVisible();
            await expect(pending.getByRole('button', { name: 'Resolve request', exact: true })).toBeVisible();
            await page.unroute('**/api/mutations/*');
            await pending.getByRole('button', { name: 'Check request', exact: true }).click();
            await expect(canonical).toHaveAttribute('data-submission-state', 'accepted');
            await expect(disclosure(canonical)).toHaveAttribute('aria-expanded', 'false');
            await refresh(page);
        } else {
            await refresh(page);
            await expect(status(canonical)).toHaveText('Starting');
            release();
        }
        await expect(status(canonical)).toHaveText('Starting');
        await expect(disclosure(canonical)).toHaveAttribute('aria-expanded', 'false');
        await expect(pending).toHaveCount(0);
    });
}
