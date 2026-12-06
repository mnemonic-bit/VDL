const { test, expect } = require('@playwright/test');
const { reset, seed, refresh, openCurrent, closeCurrent, openNewDownload } = require('./support.cjs');

const rowFor = (page, id) => page.locator(`#activeList [data-row-id="${id}"]`);
const disclosure = row => row.getByRole('button', { name: /^(Expand|Collapse) / });
const status = row => row.locator('.download-worker-status');
const startButton = row => row.getByRole('button', { name: 'Start download', exact: true });
const pauseButton = row => row.getByRole('button', { name: 'Pause download', exact: true });

async function currentDownload(page, id) {
    const response = await page.request.get('/api/current-downloads');
    expect(response.ok()).toBe(true);
    return (await response.json()).find(item => item.id === id);
}

async function holdDownloads(page) {
    expect((await page.request.post('/__test__/hold-downloads')).ok()).toBe(true);
}

async function submitUrl(page, url, options = {}) {
    const response = await page.request.post('/api/download', { data: { url, ...options } });
    expect(response.ok()).toBe(true);
    return (await response.json()).id;
}

async function serveMeasuredSpeeds(page, measurements) {
    await page.route('**/api/current-downloads', async route => {
        const response = await route.fetch();
        const rows = await response.json();
        for (const row of rows) {
            const measurement = measurements.get(row.id);
            if (measurement) Object.assign(row, measurement);
        }
        await route.fulfill({ response, json: rows });
    });
}

test.beforeEach(async ({ page }) => reset(page));
test.setTimeout(20_000);

test.afterEach(async ({ page }) => {
    await page.request.post('/__test__/release-downloads');
});

test('queued and running URL rows expose Start and Pause without routine text', async ({ page }) => {
    expect((await page.request.post('/api/preferences', { data: { max_concurrent: 1 } })).ok()).toBe(true);
    await holdDownloads(page);
    const runningId = await submitUrl(page, 'https://fixture.invalid/running-controls', { title: 'Running Controls' });
    const queuedId = await submitUrl(page, 'https://fixture.invalid/queued-controls', { title: 'Queued Controls' });
    await openCurrent(page);
    const running = rowFor(page, runningId);
    const queued = rowFor(page, queuedId);
    await expect(disclosure(queued)).toHaveAttribute('aria-expanded', 'false');
    await expect(startButton(queued).locator('.action-progress-icon use')).toHaveAttribute('href', '#i-play');
    await expect(pauseButton(running).locator('.action-progress-icon use')).toHaveAttribute('href', '#i-pause');
    for (const row of [queued, running]) {
        await expect(status(row)).toHaveCount(0);
        await disclosure(row).click();
        await expect(status(row)).toHaveCount(0);
        await row.getByRole('button', { name: 'More actions' }).click();
        await expect(row.getByRole('button', { name: 'Remove', exact: true })).toBeVisible();
        await expect(row.getByRole('button', { name: 'Pause', exact: true })).toHaveCount(0);
        await expect(row.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
        await row.getByRole('button', { name: 'More actions' }).click();
    }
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
    await expect(startButton(queued)).toBeVisible();
    await expect(status(queued)).toHaveCount(0);
    await expect(queued.locator('.item-title')).toHaveText('Queued');
    await expect(disclosure(manual)).toHaveAttribute('aria-expanded', 'false');

    await page.reload();
    await openCurrent(page);
    await expect(disclosure(admitted)).toHaveAttribute('aria-expanded', 'true');
    await expect(disclosure(queued)).toHaveAttribute('aria-expanded', 'false');
    await expect(startButton(queued)).toBeVisible();
    await expect(status(queued)).toHaveCount(0);
    await expect(queued.locator('.item-title')).toHaveText('Queued');
    await expect(disclosure(manual)).toHaveAttribute('aria-expanded', 'false');
    await disclosure(manual).click();
    await expect(disclosure(manual)).toHaveAttribute('aria-expanded', 'true');
    await disclosure(manual).click();
    await expect(disclosure(manual)).toHaveAttribute('aria-expanded', 'false');

    // Admit both waiting jobs while each fake worker continues to hold its slot.
    expect((await page.request.post('/api/preferences', { data: { max_concurrent_per_host: 3 } })).ok()).toBe(true);
    await expect(pauseButton(queued)).toBeVisible();
    await expect(disclosure(queued)).toHaveAttribute('aria-expanded', 'true');
    await expect(pauseButton(manual)).toBeVisible();
    await expect(disclosure(manual)).toHaveAttribute('aria-expanded', 'false');
    await expect(disclosure(manual)).toBeFocused();

    await seed(page, { id: manualId, status: 'downloading', progress: '25%', downloaded_bytes: 25, total_bytes: 100 });
    await expect(status(manual)).toHaveCount(0);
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
    await holdDownloads(page);
    const activeId = await submitUrl(page, 'https://fixture.invalid/long-title', { title, format: 'best' });
    await expect.poll(async () => (await currentDownload(page, activeId))?.progress).toBe('Waiting for media');
    await seed(page, { id: activeId, status: 'downloading', title, requested_format: 'best' });
    const url = 'https://fixture.invalid/no-title';
    await seed(page, { id: 'source-fallback', status: 'cancelled', url });
    await seed(page, { id: 'filename-fallback', status: 'cancelled', file: true, name: 'fallback.mp4' });
    await openCurrent(page);
    const first = rowFor(page, activeId);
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
        firstButton, first.locator('.item-title'), pauseButton(first),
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

test('slow download hint follows live measured speed through disclosure and reload', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    await holdDownloads(page);
    const id = await submitUrl(page, 'https://fixture.invalid/slow', { title: 'A slow download with a long title' });
    await expect.poll(async () => (await currentDownload(page, id))?.progress).toBe('Waiting for media');
    const healthyId = 'healthy-download';
    const measurements = new Map([
        [id, { measured_speed: null, slow_download: false }],
        [healthyId, { measured_speed: 2048, slow_download: false }],
    ]);
    await serveMeasuredSpeeds(page, measurements);
    await seed(page, { id, status: 'downloading', speed: 512000 });
    await seed(page, { id: healthyId, status: 'downloading', speed: 1024000 });
    await openCurrent(page);
    const drawer = page.locator('#currentDownloadsDrawer');
    const row = rowFor(page, id);
    const healthy = rowFor(page, healthyId);
    const warning = row.getByRole('button', { name: 'Slow download', exact: true });
    const hint = row.getByRole('tooltip');
    const summary = row.locator('.download-summary-row');
    const healthySummary = healthy.locator('.download-summary-row');
    const more = row.getByRole('button', { name: 'More actions' });
    await expect(summary).not.toContainText('Speed:');
    await expect(healthySummary).toContainText('Speed: 2 KB/s');
    await expect(healthy.getByRole('button', { name: 'Slow download' })).toHaveCount(0);

    await pauseButton(row).evaluate(button => { window.currentPrimary = button; });
    measurements.set(id, { measured_speed: 24, slow_download: true });
    // The fixture sends the usual SSE invalidation while transfer progress stays unchanged.
    await seed(page, { id, status: 'downloading' });
    await expect(summary).toContainText('Speed: 24 B/s');
    expect(await pauseButton(row).evaluate(button => button === window.currentPrimary)).toBe(true);

    for (const expanded of [true, false]) {
        await expect(disclosure(row)).toHaveAttribute('aria-expanded', String(expanded));
        const [warningBox, pauseBox, menuBox] = await Promise.all([
            warning.boundingBox(), pauseButton(row).boundingBox(), more.boundingBox(),
        ]);
        expect(warningBox.x + warningBox.width).toBeLessThanOrEqual(pauseBox.x);
        expect(pauseBox.x + pauseBox.width).toBeLessThanOrEqual(menuBox.x);
        expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(320);
        await expect(warning.locator('use')).toHaveAttribute('href', '#i-warning');
        if (expanded) await disclosure(row).click();
    }

    await warning.hover();
    await expect(hint).toHaveText('Average download speed over the past 5 minutes — 24 B/s');
    await expect(warning).toHaveAccessibleDescription('Average download speed over the past 5 minutes — 24 B/s');
    await drawer.getByRole('heading', { name: 'Current Downloads' }).hover();
    await expect(hint).toBeHidden();
    await disclosure(row).focus();
    await page.keyboard.press('Tab');
    await expect(warning).toBeFocused();
    await expect(hint).toBeVisible();
    await expect(disclosure(row)).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.press('Escape');
    await expect(hint).toBeHidden();
    await expect(warning).toBeFocused();
    await expect(drawer).toBeVisible();

    await page.keyboard.press('Enter');
    await expect(hint).toBeVisible();
    measurements.set(id, { measured_speed: 0, slow_download: true });
    await seed(page, { id, status: 'downloading' });
    await expect(hint).toHaveText('Average download speed over the past 5 minutes — 0 B/s');
    await expect(summary).toContainText('Speed: 0 B/s');
    await expect(warning).toBeFocused();
    await more.click();
    await expect(row.getByRole('button', { name: 'Open URL' })).toBeVisible();
    await more.click();

    await closeCurrent(page);
    await openCurrent(page);
    await expect(warning).toBeVisible();
    await expect(hint).toBeHidden();
    await expect(disclosure(row)).toHaveAttribute('aria-expanded', 'false');
    await page.reload();
    await openCurrent(page);
    await expect(disclosure(row)).toHaveAttribute('aria-expanded', 'true');
    await expect(summary).toContainText('Speed: 0 B/s');

    await disclosure(row).focus();
    await page.keyboard.press('Tab');
    await expect(hint).toBeVisible();
    measurements.set(id, { measured_speed: 1024, slow_download: false });
    measurements.set(healthyId, { measured_speed: 4096, slow_download: false });
    await seed(page, { id, status: 'downloading' });
    await expect(warning).toHaveCount(0);
    await expect(hint).toBeHidden();
    await expect(disclosure(row)).toBeFocused();
    await expect(summary).toContainText('Speed: 1 KB/s');
    await expect(healthySummary).toContainText('Speed: 4 KB/s');
});

test.describe('touch input', () => {
    test.use({ hasTouch: true, viewport: { width: 320, height: 720 } });

    test('tapping the slow download warning toggles its hint only', async ({ page }) => {
        const id = 'slow-touch-download';
        await serveMeasuredSpeeds(page, new Map([[id, { measured_speed: 0, slow_download: true }]]));
        await seed(page, { id, status: 'starting', progress: 'Waiting for media' });
        await openCurrent(page);
        const row = rowFor(page, id);
        const warning = row.getByRole('button', { name: 'Slow download' });
        const hint = row.getByRole('tooltip');
        await disclosure(row).tap();
        await warning.tap();
        await expect(hint).toHaveText('Average download speed over the past 5 minutes — 0 B/s');
        await warning.tap();
        await expect(hint).toBeHidden();
        await expect(disclosure(row)).toHaveAttribute('aria-expanded', 'false');
        await row.getByRole('button', { name: 'More actions' }).tap();
        await expect(row.getByRole('button', { name: 'Copy URL' })).toBeVisible();
    });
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

test('a collapsed queue row keeps Start feedback available during recovery and slot release', async ({ page }) => {
    expect((await page.request.post('/api/preferences', { data: { max_concurrent: 1 } })).ok()).toBe(true);
    await holdDownloads(page);
    const activeId = await submitUrl(page, 'https://fixture.invalid/held-worker');
    await expect.poll(async () => (await currentDownload(page, activeId))?.progress).toBe('Waiting for media');
    const id = await submitUrl(page, 'https://fixture.invalid/start-queued');
    const row = rowFor(page, id);
    await openCurrent(page);
    await expect(disclosure(row)).toHaveAttribute('aria-expanded', 'false');

    let release;
    const attempts = [];
    await page.route(`**/api/start/${id}`, async route => {
        attempts.push(route.request().postDataJSON());
        if (attempts.length > 1) return route.continue();
        await new Promise(resolve => { release = resolve; });
        return route.fulfill({ status: 500, json: {} });
    });
    await startButton(row).click();
    const feedback = row.locator('.current-download-feedback-toggle');
    await expect(feedback).toBeVisible();
    await expect(feedback).toContainText('Requesting start');
    await expect(disclosure(row)).toHaveAttribute('aria-expanded', 'false');
    await expect.poll(() => Boolean(release)).toBe(true);
    release();
    await expect(feedback).toContainText('Request not confirmed');
    await feedback.click();
    const recover = row.getByRole('button', { name: 'Recover request', exact: true });
    await expect(recover).toBeVisible();
    await expect(disclosure(row)).toHaveAttribute('aria-expanded', 'false');
    await recover.click();
    await expect(feedback).toContainText('Waiting for a download slot to be released');
    await expect(startButton(row)).toBeDisabled();
    await expect.poll(async () => (await currentDownload(page, activeId))?.pause_pending).toBe(true);
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toEqual(attempts[0]);

    await page.request.post('/__test__/release-downloads');
    const paused = rowFor(page, activeId);
    await expect(startButton(paused)).toBeEnabled();
    await expect(startButton(paused).locator('.action-progress-icon use')).toHaveAttribute('href', '#i-play');
    await expect(status(paused)).toHaveCount(0);
    await disclosure(paused).click();
    await expect(status(paused)).toHaveCount(0);
    await expect(paused.getByRole('button', { name: 'Pause download', exact: true })).toHaveCount(0);
});

test('a same-row double-click stays one action when Start becomes Pause between clicks', async ({ page }) => {
    await page.route('**/api/events', route => route.abort());
    await page.reload();
    expect((await page.request.post('/api/preferences', { data: { max_concurrent: 1 } })).ok()).toBe(true);
    await holdDownloads(page);
    await submitUrl(page, 'https://fixture.invalid/double-click-holder');
    const id = await submitUrl(page, 'https://fixture.invalid/double-click-queued');
    const row = rowFor(page, id);
    await refresh(page);
    await openCurrent(page);
    await expect.poll(() => page.evaluate(() => hasDownloadCommandProtocol('start'))).toBe(true);
    const requests = [];
    let revision;
    await page.route(`**/api/start/${id}`, route => {
        requests.push('start');
        const payload = route.request().postDataJSON();
        revision = String(BigInt(payload.expected_revision) + 1n);
        return route.fulfill({ status: 202, json: {
            id, command_revision: revision, current_attempt_id: payload.expected_attempt_id,
            command: {
                id: payload.client_mutation_id, action: 'download.start', source_attempt_id: payload.expected_attempt_id,
                attempt_id: payload.expected_attempt_id, job_id: null, status: 'dispatched',
            },
            mutation: { id: payload.client_mutation_id, domain: 'download-command', revision, outcome: 'accepted' },
        } });
    });
    await page.route(`**/api/suspend/${id}`, route => {
        requests.push('suspend');
        return route.fulfill({ status: 500, json: {} });
    });
    await page.route('**/api/current-downloads', async route => {
        const response = await route.fetch();
        const entries = await response.json();
        // Make admission observable between two native pointer clicks.
        const target = entries.find(entry => entry.id === id);
        if (revision && target) Object.assign(target, {
            status: 'downloading', progress: '25%', command_revision: revision, can_start: false, can_pause: true,
        });
        return route.fulfill({ response, json: entries });
    });
    await startButton(row).evaluate(button => {
        window.currentPrimary = button;
        window.currentPrimaryClicks = [];
        button.addEventListener('click', event => {
            window.currentPrimaryClicks.push([event.detail, button.dataset.downloadCommand]);
        });
    });
    const now = new Date();
    await page.clock.install({ time: now });
    await page.clock.pauseAt(new Date(now.getTime() + 1000));
    await startButton(row).click();
    await expect.poll(() => requests).toEqual(['start']);
    await refresh(page);
    await expect(pauseButton(row)).toBeEnabled();
    expect(await pauseButton(row).evaluate(button => button === window.currentPrimary)).toBe(true);
    const box = await pauseButton(row).boundingBox();
    await page.clock.runFor(200);
    // Reproduce a browser that restarts the click count after reconciliation.
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    expect(await page.evaluate(() => window.currentPrimaryClicks)).toEqual([[1, 'start'], [1, 'suspend']]);
    expect(await page.evaluate(id => downloadCommandIntents(id).length, id)).toBe(0);
    expect(requests).toEqual(['start']);

    await pauseButton(row).press('Enter');
    await expect.poll(() => requests).toEqual(['start', 'suspend']);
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
        await expect(pendingStatus).not.toContainText('Waiting for a download slot');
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
            await expect(pauseButton(canonical)).toBeVisible();
            release();
        }
        await expect(pauseButton(canonical)).toBeVisible();
        await expect(disclosure(canonical)).toHaveAttribute('aria-expanded', 'false');
        await expect(pending).toHaveCount(0);
    });
}
