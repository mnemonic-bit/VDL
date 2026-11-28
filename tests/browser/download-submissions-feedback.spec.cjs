const { test, expect } = require('@playwright/test');
const { reset, seed, openCurrent, closeCurrent, openNewDownload, switchAccount } = require('./support.cjs');
const { downloadAcceptance, downloadRejection } = require('./submission-support.cjs');

const submissionRows = page => page.locator('#activeList [data-submission-state]');
const acceptedRow = (page, id) => submissionRows(page).and(page.locator(`[data-download-id="${id}"]`));
const summary = page => page.locator('#downloadSubmissionSummary');
const recovery = (surface, action) => surface.locator(`[data-submission-recovery="${action}"]`);

async function ready(page) {
    await page.route('**/api/events', route => route.abort());
    await page.reload();
    await expect.poll(() => page.evaluate(() => tagCapabilities?.actions?.includes('download.submit'))).toBe(true);
    await openNewDownload(page);
    await page.locator('#urlInput').fill('https://fixture.invalid/submission');
    await expect(page.locator('#downloadSubmit')).toBeEnabled();
}

async function gate(page, result = downloadAcceptance) {
    const requests = [];
    const releases = [];
    await page.route('**/api/download', async route => {
        const payload = route.request().postDataJSON();
        requests.push(payload);
        const id = `accepted-${requests.length}`;
        await new Promise(resolve => releases.push(resolve));
        return route.fulfill({ status: 202, json: result(payload, id) });
    });
    return { requests, releases };
}

async function releaseNext(pending) {
    await expect.poll(() => pending.releases.length).toBeGreaterThan(0);
    pending.releases.shift()();
}

function collectionReads(page) {
    const reads = [];
    page.on('request', request => {
        if (/\/api\/(library|history|current-downloads)(\?|$)/.test(request.url())) reads.push(request.url());
    });
    return reads;
}

async function noReceipts(page, final = false) {
    await page.route('**/api/mutations/*', route => route.fulfill({ status: 404, json: { error: 'Mutation unavailable', final } }));
}

async function drainCallbacks(page) {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

test.beforeEach(async ({ page }) => reset(page));
test.setTimeout(25_000);
test.afterEach(async ({ page }) => {
    const response = await page.request.get('/api/current-downloads');
    if (response.ok()) for (const row of await response.json()) {
        if (['starting', 'downloading', 'paused'].includes(row.status)) await page.request.post(`/api/stop/${row.id}`);
    }
    await page.request.post('/__test__/release-downloads');
});

test('held submission renders within 50 ms, suppresses duplicates, and confirms without SSE or collection reads', async ({ page }, testInfo) => {
    await ready(page);
    await page.locator('#optionsFilename').fill('submitted-name');
    const pending = await gate(page);
    const reads = collectionReads(page);
    const local = await page.evaluate(() => {
        const before = performance.now();
        startDownload();
        startDownload();
        return {
            elapsed: performance.now() - before,
            dialogOpen: document.getElementById('newDownloadDialog').open,
        };
    });
    expect(local.elapsed).toBeLessThan(50);
    expect(local.dialogOpen).toBe(false);
    await expect(page.locator('#currentDownloadsDrawer')).toBeHidden();
    await testInfo.attach('local-feedback', { body: JSON.stringify({ local_feedback_ms: local.elapsed }), contentType: 'application/json' });
    await openCurrent(page);
    await expect(submissionRows(page)).toHaveCount(1);
    await expect(submissionRows(page)).toContainText('Waiting for server confirmation');
    await expect(submissionRows(page)).toContainText('https://fixture.invalid/submission');
    await expect.poll(() => pending.requests.length).toBe(1);
    expect(pending.requests[0].client_mutation_id).toMatch(/^\d+-[a-f0-9]{32}$/);
    expect(pending.requests[0].filename).toBe('submitted-name');
    expect(pending.requests[0].expected_revision).toBeUndefined();
    await releaseNext(pending);
    await expect(acceptedRow(page, 'accepted-1')).toContainText('Saved on server');
    await expect(acceptedRow(page, 'accepted-1')).toHaveAttribute('data-job-id', 'accepted-1-job');
    await expect(acceptedRow(page, 'accepted-1')).toHaveAttribute('data-attempt-id', 'accepted-1-attempt');
    await expect(submissionRows(page)).toHaveCount(1);
    expect(reads).toHaveLength(0);
    await closeCurrent(page);
    await expect(summary(page)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Dismiss', exact: true })).toHaveCount(0);
});

for (const firstSignal of ['acknowledgement', 'collection']) {
    test(`a real submission converges after ${firstSignal} arrives first, then follows SSE worker updates`, async ({ page }) => {
        await ready(page);
        await page.request.post('/__test__/hold-downloads');
        let accepted;
        let release;
        await page.route('**/api/download', async route => {
            const response = await route.fetch();
            expect(response.status()).toBe(202);
            accepted = await response.json();
            await new Promise(resolve => { release = resolve; });
            return route.fulfill({ response });
        });
        await page.locator('#downloadSubmit').click();
        await expect.poll(() => Boolean(release)).toBe(true);
        await openCurrent(page);
        const current = page.locator(`#activeList [data-row-id="${accepted.id}"]`);
        const finished = page.locator(`#historyList [data-row-id="${accepted.id}"]`);
        await expect(submissionRows(page)).toContainText('Waiting for server confirmation');
        if (firstSignal === 'collection') {
            await page.evaluate(() => fetchHistory());
            await expect(current).toHaveCount(1);
            await expect(submissionRows(page)).not.toContainText('Saved on server');
        }

        const acknowledgement = page.waitForResponse(response => new URL(response.url()).pathname === '/api/download');
        release();
        await (await acknowledgement).finished();
        if (firstSignal === 'acknowledgement') {
            await expect(acceptedRow(page, accepted.id)).toContainText('Saved on server');
        } else {
            await expect(current).toHaveCount(1);
            await expect(submissionRows(page)).toHaveCount(0);
        }

        await page.unroute('**/api/events');
        await page.evaluate(() => { connectEventStream(); });
        await expect(current).toHaveCount(1);
        await expect(submissionRows(page)).toHaveCount(0);
        await page.request.post('/__test__/release-downloads');
        await expect(current).toHaveCount(0);
        await closeCurrent(page);
        await expect(finished).toBeVisible();
        await expect(finished).toHaveCount(1);
        await expect(summary(page)).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'Dismiss', exact: true })).toHaveCount(0);
    });
}

test('an empty Current Downloads read clears a saved placeholder only if it started after acknowledgement', async ({ page }) => {
    await ready(page);
    const pending = await gate(page);
    let releaseRead;
    let reads = 0;
    await page.route('**/api/current-downloads', async route => {
        if (++reads === 1) await new Promise(resolve => { releaseRead = resolve; });
        return route.fulfill({ json: [] });
    });
    await page.locator('#downloadSubmit').click();
    await openCurrent(page);
    const olderRead = page.evaluate(() => fetchDownloadCollection('current'));
    await expect.poll(() => Boolean(releaseRead)).toBe(true);

    await releaseNext(pending);
    const saved = acceptedRow(page, 'accepted-1');
    await expect(saved).toContainText('Saved on server');
    releaseRead();
    await olderRead;
    await expect(saved).toBeVisible();

    await page.evaluate(() => fetchDownloadCollection('current'));
    await expect(saved).toHaveCount(0);
    await expect(page.locator('#currentEmpty')).toHaveText('No current downloads.');
    expect(reads).toBe(2);
});

test('newer quality, container and filename drafts survive acceptance and retain focus', async ({ page }) => {
    await ready(page);
    await page.locator('#optionsQualitySelect').selectOption('bestvideo[height<=360]+bestaudio/best');
    await page.locator('#optionsFilename').fill('submitted-name');
    const pending = await gate(page);
    await page.locator('#downloadSubmit').click();
    await expect.poll(() => pending.requests.length).toBe(1);
    await openNewDownload(page);
    await page.locator('#urlInput').fill('https://fixture.invalid/newer-options');
    await expect(page.locator('#optionsFilename')).toBeEditable();
    await page.locator('#optionsQualitySelect').selectOption('');
    await page.locator('#optionsContainerSelect').selectOption('mp4');
    await page.locator('#optionsFilename').fill('newer-name');
    await releaseNext(pending);
    await expect(acceptedRow(page, 'accepted-1')).toHaveAttribute('data-submission-state', 'accepted');
    await expect(page.locator('#downloadSubmit')).toBeEnabled();
    await expect(page.locator('#newDownloadDialog')).toBeVisible();
    await expect(page.locator('#optionsFilename')).toHaveValue('newer-name');
    await expect(page.locator('#optionsFilename')).toBeFocused();
    await expect(page.locator('#optionsQualitySelect')).toHaveValue('');
    await expect(page.locator('#optionsContainerSelect')).toHaveValue('mp4');
    expect(pending.requests[0].filename).toBe('submitted-name');
    expect(pending.requests[0].format).toBe('bestvideo[height<=360]+bestaudio/best');
});

test('a replacement URL and a late old probe cannot be cleared by an older acceptance', async ({ page }) => {
    await ready(page);
    const pending = await gate(page);
    await page.locator('#downloadSubmit').click();
    await expect.poll(() => pending.requests.length).toBe(1);
    await openNewDownload(page);
    let oldProbe;
    await page.route('**/api/probe', route => {
        if (route.request().postDataJSON().url.endsWith('/old-probe')) { oldProbe = route; return; }
        return route.fulfill({ json: { title: 'New draft', resolutions: ['720p'], containers: ['mp4'] } });
    });
    await page.locator('#urlInput').fill('https://fixture.invalid/old-probe');
    await expect.poll(() => Boolean(oldProbe)).toBe(true);
    await page.locator('#urlInput').fill('https://fixture.invalid/new-draft');
    await expect(page.locator('#optionsFilename')).toHaveAttribute('placeholder', /New draft/);
    await page.locator('#optionsFilename').fill('keep-new-options');
    await oldProbe.fulfill({ json: { title: 'Obsolete title', resolutions: ['360p'], containers: ['webm'] } });
    await releaseNext(pending);
    await expect(acceptedRow(page, 'accepted-1')).toHaveAttribute('data-submission-state', 'accepted');
    await expect(page.locator('#downloadSubmit')).toBeEnabled();
    await expect(page.locator('#newDownloadDialog')).toBeVisible();
    await expect(page.locator('#urlInput')).toHaveValue('https://fixture.invalid/new-draft');
    await expect(page.locator('#optionsFilename')).toHaveValue('keep-new-options');
    await expect(page.locator('#optionsFilename')).toHaveAttribute('placeholder', /New draft/);
});

test('a queued download shows the replacement URL’s probed title after submission and reload', async ({ page }) => {
    expect((await page.request.post('/__test__/preferences', { data: { max_concurrent: '1' } })).ok()).toBe(true);
    expect((await page.request.post('/__test__/hold-downloads')).ok()).toBe(true);
    const first = await page.request.post('/api/download', {
        data: { url: 'https://fixture.invalid/occupy-slot' },
    });
    expect(first.ok()).toBe(true);

    await expect.poll(() => page.evaluate(() => tagCapabilities?.actions?.includes('download.submit'))).toBe(true);
    await openNewDownload(page);
    const url = page.locator('#urlInput');
    const filename = page.locator('#optionsFilename');
    await url.fill('https://fixture.invalid/initial-title');
    await expect(filename).toHaveAttribute('placeholder', /initial-title/);
    await url.fill('https://fixture.invalid/raw-title');
    await expect(filename).toHaveAttribute('placeholder', /Rock & Roll <Live>/);

    const submission = page.waitForResponse(response => new URL(response.url()).pathname === '/api/download');
    await page.locator('#downloadSubmit').click();
    const accepted = await submission;
    expect(accepted.status()).toBe(202);
    const { id } = await accepted.json();
    await expect(page.locator('#newDownloadDialog')).toBeHidden();

    const queued = page.locator(`#currentDownloadsDrawer [data-row-id="${id}"]`);
    await openCurrent(page);
    await expect(queued.locator('.download-summary-row')).toContainText('Waiting for a download slot');
    await expect(queued.locator('.item-title')).toHaveText('Rock & Roll <Live>');

    await page.reload();
    await openCurrent(page);
    await expect(queued.locator('.download-summary-row')).toContainText('Waiting for a download slot');
    await expect(queued.locator('.item-title')).toHaveText('Rock & Roll <Live>');
    await expect(queued).toHaveCount(1);
    await expect(submissionRows(page)).toHaveCount(0);
});

test('two submissions keep independent pending rows and captured options while both responses are held', async ({ page }) => {
    await ready(page);
    const pending = await gate(page);
    await page.locator('#optionsQualitySelect').selectOption('bestvideo[height<=360]+bestaudio/best');
    await page.locator('#optionsFilename').fill('first-submitted-name');
    await page.locator('#downloadSubmit').click();
    await expect(page.locator('#newDownloadDialog')).toBeHidden();
    await expect.poll(() => pending.requests.length).toBe(1);

    await openNewDownload(page);
    await expect(page.locator('#urlInput')).toHaveValue('');
    await page.locator('#urlInput').fill('https://fixture.invalid/second-submission');
    await expect(page.locator('#downloadSubmit')).toBeEnabled();
    await page.locator('#optionsContainerSelect').selectOption('mp4');
    await page.locator('#optionsFilename').fill('second-submitted-name');
    await page.locator('#downloadSubmit').click();
    await expect(page.locator('#newDownloadDialog')).toBeHidden();
    await expect(page.locator('#currentDownloadsDrawer')).toBeHidden();

    await openCurrent(page);
    await expect(submissionRows(page)).toHaveCount(2);
    await expect(submissionRows(page).filter({ hasText: 'https://fixture.invalid/submission' })).toContainText('first-submitted-name');
    await expect(submissionRows(page).filter({ hasText: 'https://fixture.invalid/second-submission' })).toContainText('second-submitted-name');
    await expect.poll(() => pending.requests.length).toBe(2);
    expect(pending.requests[0]).toMatchObject({
        url: 'https://fixture.invalid/submission',
        filename: 'first-submitted-name',
        format: 'bestvideo[height<=360]+bestaudio/best',
    });
    expect(pending.requests[1]).toMatchObject({
        url: 'https://fixture.invalid/second-submission',
        filename: 'second-submitted-name',
        format: expect.stringContaining('[ext=mp4]'),
    });
    expect(pending.requests[0].client_mutation_id).not.toBe(pending.requests[1].client_mutation_id);

    await releaseNext(pending);
    await expect(acceptedRow(page, 'accepted-1')).toContainText('Saved on server');
    await expect(submissionRows(page).filter({ hasText: 'https://fixture.invalid/second-submission' })).toContainText('Waiting for server confirmation');
    await releaseNext(pending);
    await expect(acceptedRow(page, 'accepted-2')).toContainText('Saved on server');
});

test('definite validation rejection retains input for explicit recovery in Current Downloads', async ({ page }) => {
    await ready(page);
    await page.locator('#optionsFilename').fill('recoverable-name');
    await page.route('**/api/download', route => route.fulfill({ status: 400, json: downloadRejection(route.request().postDataJSON(), '<img src=x onerror=alert(1)> invalid filename') }));
    await page.locator('#downloadSubmit').click();
    await expect(page.locator('#newDownloadDialog')).toBeHidden();
    await openCurrent(page);
    await expect(submissionRows(page)).toHaveAttribute('data-submission-state', 'rejected');
    await expect(submissionRows(page)).toContainText('invalid filename');
    await expect(submissionRows(page)).toContainText('https://fixture.invalid/submission');
    await expect(submissionRows(page).locator('img')).toHaveCount(0);
    await expect(submissionRows(page)).not.toContainText('Saved on server');
    await submissionRows(page).getByRole('button', { name: 'Use submitted input', exact: true }).click();
    await expect(page.locator('#newDownloadDialog')).toBeVisible();
    await expect(page.locator('#urlInput')).toHaveValue('https://fixture.invalid/submission');
    await expect(page.locator('#optionsFilename')).toHaveValue('recoverable-name');
    await expect(page.locator('#downloadSubmit')).toBeEnabled();
});

test('local admission refusal keeps the submitted draft and explains the validation failure', async ({ page }) => {
    await ready(page);
    let writes = 0;
    await page.route('**/api/download', route => { writes++; return route.abort(); });
    const filename = 'x'.repeat(1025);
    await page.locator('#optionsFilename').fill(filename);
    await page.locator('#downloadSubmit').click();
    await expect(page.locator('#newDownloadDialog')).toBeVisible();
    await expect(page.locator('#downloadSubmissionStatus')).toContainText('download options are too long');
    await expect(page.locator('#urlInput')).toHaveValue('https://fixture.invalid/submission');
    await expect(page.locator('#optionsFilename')).toHaveValue(filename);
    await expect(submissionRows(page)).toHaveCount(0);
    expect(writes).toBe(0);
});

for (const outcome of ['acceptance', 'rejection', 'timeout']) {
    test(`the Library stays scrollable with no submission controls while held and after ${outcome}`, async ({ page }) => {
        await page.setViewportSize({ width: 740, height: 550 });
        for (let index = 0; index < 8; index++) {
            await seed(page, { id: `scroll0${index}`, status: 'finished', progress: '100%' });
        }
        await ready(page);
        await expect(page.locator('#historyList [data-row-id]')).toHaveCount(8);
        await page.clock.install();
        await noReceipts(page);
        let request;
        await page.route('**/api/download', route => { request = route; });
        await page.locator('#downloadSubmit').click();
        await expect.poll(() => Boolean(request)).toBe(true);

        const checkLibrary = async () => {
            await expect(page.locator('#newDownloadDialog')).toBeHidden();
            await expect(page.locator('#currentDownloadsDrawer')).toBeHidden();
            await page.evaluate(() => window.scrollTo(0, 0));
            await page.mouse.move(370, 400);
            await page.mouse.wheel(0, 10000);
            await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
            await expect(page.locator('#versionFooter')).toBeInViewport();
            await expect(summary(page)).toHaveCount(0);
            await expect(page.getByRole('button', { name: /^(Dismiss|Check request|Recover request|Resolve request|Use submitted input)$/ })).toHaveCount(0);
            expect(await page.locator('body').innerText()).not.toMatch(/Waiting for server confirmation|Saved on server|Download request (accepted|not confirmed)|invalid filename/i);
        };
        await checkLibrary();

        if (outcome === 'timeout') {
            await page.clock.fastForward(30_100);
        } else {
            const payload = request.request().postDataJSON();
            const accepted = outcome === 'acceptance';
            await request.fulfill({
                status: accepted ? 202 : 400,
                json: accepted ? downloadAcceptance(payload) : downloadRejection(payload, 'invalid filename'),
            });
        }
        await expect(submissionRows(page)).toHaveAttribute('data-submission-state', {
            acceptance: 'accepted', rejection: 'rejected', timeout: 'unconfirmed',
        }[outcome]);
        await checkLibrary();
    });
}

for (const fault of ['malformed success', 'server error', 'transport loss', 'wrong correlation', 'wrong job identity']) {
    test(`${fault} shows an unconfirmed drawer row with explicit recovery`, async ({ page }) => {
        await ready(page);
        await noReceipts(page);
        let writes = 0;
        await page.route('**/api/download', route => {
            writes++;
            if (fault === 'transport loss') return route.abort('failed');
            const payload = route.request().postDataJSON();
            const body = downloadAcceptance(payload);
            if (fault === 'wrong correlation') body.mutation.id = 'uncorrelated';
            if (fault === 'wrong job identity') body.job.download_id = 'foreign';
            return route.fulfill({ status: fault === 'server error' ? 500 : 202,
                json: fault === 'malformed success' || fault === 'server error' ? { id: 'ambiguous' } : body });
        });
        await page.locator('#downloadSubmit').click();
        await expect(page.locator('#newDownloadDialog')).toBeHidden();
        await openCurrent(page);
        await expect(submissionRows(page)).toContainText('Download request not confirmed');
        await expect(submissionRows(page)).toHaveAttribute('data-submission-state', 'unconfirmed');
        await expect(submissionRows(page)).toContainText('https://fixture.invalid/submission');
        await expect(submissionRows(page)).not.toContainText('Saved on server');
        await expect(recovery(submissionRows(page), 'check')).toBeVisible();
        await expect(recovery(submissionRows(page), 'replay')).toBeVisible();
        await closeCurrent(page);
        await openNewDownload(page);
        await expect(page.locator('#urlInput')).toHaveValue('');
        await expect(page.locator('#downloadSubmit')).toBeDisabled();
        expect(writes).toBe(1);
    });
}

test('missing receipts and matching Current reads leave an unknown request unresolved', async ({ page }) => {
    await ready(page);
    await noReceipts(page);
    await page.route('**/api/download', async route => {
        const response = await route.fetch();
        expect(response.status()).toBe(202);
        return route.abort('failed');
    });
    await page.request.post('/__test__/hold-downloads');
    await page.locator('#downloadSubmit').click();
    await expect(submissionRows(page)).toContainText('Download request not confirmed');
    await page.evaluate(() => fetchHistory());
    await openCurrent(page);
    await recovery(submissionRows(page), 'check').click();
    await expect(submissionRows(page)).toContainText('Download request not confirmed');
    await recovery(submissionRows(page), 'resolve').click();
    await expect(submissionRows(page)).toHaveAttribute('data-submission-state', 'unconfirmed');
    expect(await (await page.request.get('/api/current-downloads')).json()).toHaveLength(1);
});

for (const mode of ['check', 'replay']) {
    test(`real post-commit response loss recovers one job and History attempt by ${mode}`, async ({ page }) => {
        await ready(page);
        await page.request.post('/__test__/hold-downloads');
        await noReceipts(page);
        const requests = [];
        const acknowledgements = [];
        await page.route('**/api/download', async route => {
            requests.push(route.request().postDataJSON());
            const response = await route.fetch();
            acknowledgements.push(await response.json());
            expect(response.status()).toBe(202);
            if (requests.length === 1) return route.abort('failed');
            return route.fulfill({ response });
        });
        const automaticCheck = page.waitForResponse(response => response.url().includes('/api/mutations/'));
        await page.locator('#downloadSubmit').click();
        await expect(submissionRows(page)).toContainText('Download request not confirmed');
        await (await automaticCheck).finished();
        await drainCallbacks(page);
        if (mode === 'check') await page.unroute('**/api/mutations/*');
        await openCurrent(page);
        await recovery(submissionRows(page), mode).click();
        const first = acknowledgements[0];
        await expect(acceptedRow(page, first.id)).toContainText('Saved on server');
        expect(first.mutation.outcome).toBe('accepted');
        if (mode === 'replay') {
            expect(requests).toHaveLength(2);
            expect(requests[1]).toEqual(requests[0]);
            expect(acknowledgements[1].job.id).toBe(first.job.id);
            expect(acknowledgements[1].current_attempt_id).toBe(first.current_attempt_id);
        }
        const current = await (await page.request.get('/api/current-downloads')).json();
        expect(current).toHaveLength(1);
        expect(current[0].id).toBe(first.id);
        expect(current[0].current_attempt_id).toBe(first.current_attempt_id);
        expect(current[0].job_id).toBe(first.job.id);
        const attempts = await (await page.request.get('/api/history')).json();
        expect(attempts.items.filter(item => item.download_id === first.id)).toHaveLength(1);
        expect(attempts.items.find(item => item.download_id === first.id).id).toBe(first.current_attempt_id);
    });
}

test('two intentional later submissions of the same URL have distinct mutation and job identities', async ({ page }) => {
    await ready(page);
    await page.request.post('/__test__/hold-downloads');
    const accepted = [];
    await page.route('**/api/download', async route => {
        const response = await route.fetch();
        accepted.push(await response.json());
        return route.fulfill({ response });
    });
    for (let index = 0; index < 2; index++) {
        if (index) {
            await openNewDownload(page);
            await page.locator('#urlInput').fill('https://fixture.invalid/submission');
            await expect(page.locator('#downloadSubmit')).toBeEnabled();
        }
        await page.locator('#downloadSubmit').click();
        await expect(page.locator('#newDownloadDialog')).toBeHidden();
    }
    await expect.poll(() => accepted.length).toBe(2);
    expect(accepted[1].id).not.toBe(accepted[0].id);
    expect(accepted[1].mutation.id).not.toBe(accepted[0].mutation.id);
    expect(accepted[1].job.id).not.toBe(accepted[0].job.id);
    expect(accepted[1].current_attempt_id).not.toBe(accepted[0].current_attempt_id);
});

test('slow acceptance explains waiting after five seconds and late acceptance still confirms', async ({ page }) => {
    await ready(page);
    await page.clock.install();
    const pending = await gate(page);
    await page.locator('#downloadSubmit').click();
    await expect.poll(() => pending.requests.length).toBe(1);
    await page.clock.fastForward(5100);
    await expect(submissionRows(page)).toContainText(/Still waiting|taking longer/i);
    await page.clock.fastForward(25100);
    await expect(submissionRows(page)).toContainText('Download request not confirmed');
    await releaseNext(pending);
    await expect(acceptedRow(page, 'accepted-1')).toHaveAttribute('data-submission-state', 'accepted');
});

test('expired unknown request only releases after the server serializes final absence', async ({ page }) => {
    await ready(page);
    await page.clock.install();
    await noReceipts(page);
    await page.route('**/api/download', route => route.abort('failed'));
    await page.locator('#downloadSubmit').click();
    await expect(submissionRows(page)).toContainText('Download request not confirmed');
    await page.clock.fastForward(24 * 60 * 60 * 1000 + 1000);
    await page.unroute('**/api/mutations/*');
    await noReceipts(page, true);
    await openCurrent(page);
    await recovery(submissionRows(page), 'check').click();
    await recovery(submissionRows(page), 'resolve').click();
    await expect(submissionRows(page)).toHaveCount(0);
});

for (const denial of [401, 403]) {
    test(`${denial} fences pending submission state and does not expose a replay`, async ({ page }) => {
        await ready(page);
        await page.route('**/api/download', async route => {
            // Expire the authenticated session as well as the transport response;
            // a still-valid session legitimately redirects /login back to /.
            if (denial === 401) await page.request.post('/logout');
            return route.fulfill({ status: denial, json: { error: 'Unavailable' } });
        });
        await page.locator('#downloadSubmit').click();
        if (denial === 401) {
            await expect(page).toHaveURL(/\/login$/);
            await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
            await expect(summary(page)).toHaveCount(0);
        } else {
            await expect.poll(() => page.evaluate(() => tagMutations.hasPending())).toBe(false);
            await expect(submissionRows(page)).toHaveCount(0);
        }
        await expect(recovery(submissionRows(page), 'replay')).toHaveCount(0);
    });
}

test('authentication reset fences an old accepted callback and clears submitted private input', async ({ page }) => {
    await ready(page);
    const pending = await gate(page);
    await page.locator('#optionsFilename').fill('private-name');
    await page.locator('#downloadSubmit').click();
    await expect.poll(() => pending.requests.length).toBe(1);
    await page.evaluate(() => resetTagSession());
    const acknowledgement = page.waitForResponse(response => new URL(response.url()).pathname === '/api/download');
    await releaseNext(pending);
    await (await acknowledgement).finished();
    await drainCallbacks(page);
    await expect(submissionRows(page)).toHaveCount(0);
    await expect(page.locator('#urlInput')).toHaveValue('');
    await expect(page.locator('#optionsFilename')).toHaveValue('');
    expect(await page.evaluate(() => tagMutations.hasPending())).toBe(false);
});

test('sign out and account switch cannot revive a submitted URL or an old response', async ({ page }) => {
    await ready(page);
    expect((await page.request.post('/api/users', { data: {
        username: 'submission-next-account', name: 'Next Submission Account', password: 'next-password', role: 'normal',
    } })).ok()).toBe(true);
    let release;
    let delivered = false;
    await page.route('**/api/download', async route => {
        const payload = route.request().postDataJSON();
        await new Promise(resolve => { release = resolve; });
        await route.fulfill({ status: 202, json: downloadAcceptance(payload) }).catch(() => {});
        delivered = true;
    });
    await page.locator('#downloadSubmit').click();
    await expect.poll(() => Boolean(release)).toBe(true);
    await expect(page.locator('#newDownloadDialog')).toBeHidden();
    await switchAccount(page, 'submission-next-account', 'next-password');
    release();
    await expect.poll(() => delivered).toBe(true);
    await expect(submissionRows(page)).toHaveCount(0);
    expect(await page.evaluate(() => tagMutations.hasPending())).toBe(false);
    await openNewDownload(page);
    await expect(page.locator('#urlInput')).toHaveValue('');
});

test('legacy capability keeps immediate pending feedback and never offers receipt replay', async ({ page }) => {
    await page.route('**/api/client-capabilities', async route => {
        const response = await route.fetch();
        const body = await response.json();
        body.actions = body.actions.filter(action => action !== 'download.submit');
        return route.fulfill({ response, json: body });
    });
    await page.route('**/api/events', route => route.abort());
    await page.reload();
    await expect.poll(() => page.evaluate(() => tagCapabilities && !tagCapabilities.actions.includes('download.submit'))).toBe(true);
    await openNewDownload(page);
    await page.locator('#urlInput').fill('https://fixture.invalid/legacy');
    await expect(page.locator('#downloadSubmit')).toBeEnabled();
    let release;
    let payload;
    let writes = 0;
    const receipts = [];
    page.on('request', request => { if (request.url().includes('/api/mutations/')) receipts.push(request.url()); });
    await page.route('**/api/download', async route => {
        payload = route.request().postDataJSON();
        writes++;
        await new Promise(resolve => { release = resolve; });
        return route.fulfill({ status: 500, json: {} });
    });
    await page.locator('#downloadSubmit').click();
    await openCurrent(page);
    await expect(submissionRows(page)).toContainText('Waiting for server confirmation');
    await expect.poll(() => Boolean(release)).toBe(true);
    expect(payload.client_mutation_id).toBeUndefined();
    await page.evaluate(() => startDownload());
    expect(writes).toBe(1);
    release();
    await expect(submissionRows(page)).toContainText('Download request not confirmed');
    await expect(submissionRows(page)).toContainText('The original may still complete');
    await expect(recovery(submissionRows(page), 'current')).toBeVisible();
    await expect(recovery(submissionRows(page), 'replay')).toHaveCount(0);
    expect(receipts).toHaveLength(0);
});

for (const theme of ['light', 'dark']) {
    test(`${theme} keyboard submission and recovery remain readable at narrow width with reduced motion`, async ({ page }) => {
        await ready(page);
        await page.setViewportSize({ width: 390, height: 850 });
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
        const pending = await gate(page, () => ({ id: 'malformed' }));
        await noReceipts(page);
        await page.locator('#urlInput').focus();
        await page.locator('#urlInput').press('Enter');
        await openCurrent(page);
        await expect(submissionRows(page)).toContainText('Waiting for server confirmation');
        await expect(submissionRows(page).locator('[role="status"]')).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await releaseNext(pending);
        await expect(submissionRows(page)).toContainText('Download request not confirmed');
        const check = recovery(submissionRows(page), 'check');
        await check.focus();
        await check.press('Enter');
        await expect(submissionRows(page)).toContainText('Download request not confirmed');
        await expect(check).toBeFocused();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    });
}

test('a discovered committed download deleted before its acknowledgement cannot revive presentation or recovery', async ({ page }) => {
    await ready(page);
    await page.locator('#urlInput').fill('https://fixture.invalid/missing-deleted-submission');
    await expect(page.locator('#downloadSubmit')).toBeEnabled();
    let accepted;
    let release;
    await page.route('**/api/download', async route => {
        const response = await route.fetch();
        accepted = await response.json();
        await new Promise(resolve => { release = resolve; });
        return route.fulfill({ response });
    });
    await page.locator('#downloadSubmit').click();
    await expect.poll(() => Boolean(release)).toBe(true);
    expect(accepted.mutation.outcome).toBe('accepted');
    await openNewDownload(page);
    await page.locator('#urlInput').fill('https://fixture.invalid/newer-after-delete');
    await expect(page.locator('#optionsFilename')).toBeEditable();
    await page.locator('#optionsFilename').fill('retain-after-deletion');
    await expect.poll(async () => {
        const history = await (await page.request.get('/api/history')).json();
        return history.items.find(item => item.id === accepted.current_attempt_id)?.status;
    }).toBe('error');
    await page.evaluate(id => checkTagAvailability(id), accepted.id);
    expect(await page.evaluate(id => tagState.selectDownload(id)?.id, accepted.id)).toBe(accepted.id);
    await page.evaluate(id => deleteDownload(id), accepted.id);
    await expect.poll(async () => (await page.request.get(`/api/downloads/${accepted.id}/editable-state`)).status()).toBe(404);
    await expect.poll(() => page.evaluate(id => tagState.isFenced(id), accepted.id)).toBe(true);
    const acknowledgement = page.waitForResponse(response => new URL(response.url()).pathname === '/api/download');
    release();
    await (await acknowledgement).finished();
    await drainCallbacks(page);
    await expect(submissionRows(page)).toHaveCount(0);
    await expect(page.locator(`[data-row-id="${accepted.id}"]`)).toHaveCount(0);
    const receipt = await page.request.get(`/api/mutations/${accepted.mutation.id}`);
    expect(receipt.status()).toBe(404);
    await expect(recovery(submissionRows(page), 'replay')).toHaveCount(0);
    await expect(page.locator('#urlInput')).toHaveValue('https://fixture.invalid/newer-after-delete');
    await expect(page.locator('#optionsFilename')).toHaveValue('retain-after-deletion');
    await expect(page.locator('#optionsFilename')).toBeFocused();
});

test('reload clears the in-memory operation and never replays a submitted URL or options', async ({ page }) => {
    await ready(page);
    await noReceipts(page);
    await page.locator('#optionsFilename').fill('private-reload-name');
    let writes = 0;
    await page.route('**/api/download', () => { writes++; });
    await page.locator('#downloadSubmit').click();
    await expect.poll(() => writes).toBe(1);
    await openCurrent(page);
    await expect(submissionRows(page)).toContainText('Waiting for server confirmation');
    page.once('dialog', dialog => dialog.accept());
    await page.reload();
    await expect.poll(() => page.evaluate(() => Boolean(tagCapabilities))).toBe(true);
    await expect(submissionRows(page)).toHaveCount(0);
    expect(await page.evaluate(() => tagMutations.hasPending())).toBe(false);
    await openNewDownload(page);
    await expect(page.locator('#urlInput')).toHaveValue('');
    await expect(page.locator('#optionsFilename')).toHaveValue('');
    expect(writes).toBe(1);
    expect(await (await page.request.get('/api/current-downloads')).json()).toHaveLength(0);
    const persisted = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }));
    expect(persisted).not.toContain('https://fixture.invalid/submission');
    expect(persisted).not.toContain('private-reload-name');
});


test('a rejected old request retains submitted options separately and restores them only by explicit choice', async ({ page }) => {
    await ready(page);
    await page.locator('#optionsQualitySelect').selectOption('bestvideo[height<=360]+bestaudio/best');
    await page.locator('#optionsContainerSelect').selectOption('mp4');
    await page.locator('#optionsFilename').fill('failed-original-name');
    let request;
    await page.route('**/api/download', route => { request = route; });
    await page.locator('#downloadSubmit').click();
    await expect.poll(() => Boolean(request)).toBe(true);
    await openNewDownload(page);
    await page.locator('#urlInput').fill('https://fixture.invalid/newer-rejection-draft');
    await expect(page.locator('#optionsFilename')).toBeEditable();
    await page.locator('#optionsFilename').fill('keep-newer-name');
    await request.fulfill({ status: 400, json: downloadRejection(request.request().postDataJSON()) });
    await expect(submissionRows(page)).toContainText('invalid');
    await expect(page.locator('#urlInput')).toHaveValue('https://fixture.invalid/newer-rejection-draft');
    await expect(page.locator('#optionsFilename')).toHaveValue('keep-newer-name');
    await page.getByRole('button', { name: 'Close new download' }).click();
    await openCurrent(page);
    await submissionRows(page).getByRole('button', { name: 'Use submitted input', exact: true }).click();
    await expect(page.locator('#urlInput')).toHaveValue('https://fixture.invalid/submission');
    await expect(page.locator('#downloadSubmit')).toBeEnabled();
    await expect(page.locator('#optionsQualitySelect')).toHaveValue('bestvideo[height<=360]+bestaudio/best');
    await expect(page.locator('#optionsContainerSelect')).toHaveValue('mp4');
    await expect(page.locator('#optionsFilename')).toHaveValue('failed-original-name');
});

test('canonical quota refusal preserves input without unknown recovery and explicit review creates a fresh operation', async ({ page }) => {
    await ready(page);
    await page.locator('#optionsFilename').fill('quota-preserved-name');
    const requests = [];
    const receipts = [];
    page.on('request', request => { if (request.url().includes('/api/mutations/')) receipts.push(request.url()); });
    await page.route('**/api/download', route => {
        const payload = route.request().postDataJSON();
        requests.push(payload);
        if (requests.length === 1) return route.fulfill({ status: 429, json: downloadRejection(payload, 'Too many mutations; wait before submitting more') });
        return route.fulfill({ status: 202, json: downloadAcceptance(payload, 'quota-next-operation') });
    });
    await page.locator('#downloadSubmit').click();
    await openCurrent(page);
    await expect(submissionRows(page)).toContainText('Too many mutations');
    await expect(submissionRows(page)).toHaveAttribute('data-submission-state', 'rejected');
    await expect(submissionRows(page)).not.toContainText('not confirmed');
    await expect(recovery(submissionRows(page), 'replay')).toHaveCount(0);
    await expect(recovery(submissionRows(page), 'check')).toHaveCount(0);
    expect(receipts).toHaveLength(0);
    await submissionRows(page).getByRole('button', { name: 'Use submitted input', exact: true }).click();
    await expect(page.locator('#urlInput')).toHaveValue('https://fixture.invalid/submission');
    await expect(page.locator('#optionsFilename')).toHaveValue('quota-preserved-name');
    await expect(page.locator('#downloadSubmit')).toBeEnabled();
    await page.locator('#downloadSubmit').click();
    await expect(page.locator('#newDownloadDialog')).toBeHidden();
    await expect.poll(() => requests.length).toBe(2);
    expect(requests[1].client_mutation_id).not.toBe(requests[0].client_mutation_id);
    expect(requests[1].url).toBe(requests[0].url);
    expect(requests[1].filename).toBe('quota-preserved-name');
    await expect(acceptedRow(page, 'quota-next-operation')).toHaveAttribute('data-submission-state', 'accepted');
});
