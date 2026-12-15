const { test, expect } = require('@playwright/test');
const { reset, seed, refresh } = require('./support.cjs');

test.beforeEach(async ({ page }) => reset(page));

test('Duplicates shows confirmed members and links to their History items', async ({ page }) => {
    // Grouping cannot overwrite adopted metadata without canonical revisions.
    await seed(page, {
        id: 'duplicate-one', status: 'finished', file: true,
        name: 'first--a1b2c3d4e5f6.mp4', display_filename: 'source.mp4',
        title: 'First video', source_type: 'upload', mounted_import: true,
    });
    await seed(page, {
        id: 'duplicate-two', status: 'finished', file: true, name: 'second.mp4',
        display_filename: 'other.mp4', title: 'Second video', source_type: 'upload',
    });
    expect((await page.request.post('/api/tags/duplicate-one', { data: { tag: 'Archive' } })).ok()).toBe(true);
    expect((await page.request.post('/api/tags/duplicate-two', { data: { tag: 'Inbox' } })).ok()).toBe(true);
    await refresh(page);
    const entries = await (await page.request.get('/api/library')).json();
    const first = entries.find(entry => entry.id === 'duplicate-one');
    const second = entries.find(entry => entry.id === 'duplicate-two');
    await page.route('**/api/duplicates', route => route.fulfill({
        json: {
            groups: [{
                byte_size: 100,
                item_count: 2,
                items: [first, second],
            }],
            pending_count: 1,
            unavailable_count: 2,
        },
    }));

    await page.locator('#accountMenuButton').click();
    await page.locator('#attemptHistoryButton').click();
    await page.locator('#duplicatesViewButton').click();
    await expect(page.locator('#historyMain')).toBeHidden();
    await expect(page.locator('#duplicatesStatus')).toHaveText(
        '1 confirmed group · 1 pending · 2 unavailable');
    await expect(page.locator('.duplicate-group')).toHaveCount(1);
    await expect(page.locator('.duplicate-member')).toHaveCount(2);
    await expect(page.locator('.duplicate-member').first()).toContainText('source.mp4');
    await expect(page.locator('.duplicate-member').first()).toContainText('Mounted import');
    await expect(page.locator('.duplicate-member').first()).toContainText('Archive');
    await expect(page.locator('#duplicatesPanel')).not.toContainText('first--a1b2c3d4e5f6.mp4');

    await page.locator('[data-duplicate-id="duplicate-one"] .duplicate-history-link').click();
    await expect(page.locator('#historyMain')).toBeVisible();
    await expect(page.locator('#history-item-duplicate-one')).toBeVisible();
});

async function openDuplicates(page) {
    await page.locator('#accountMenuButton').click();
    await page.locator('#attemptHistoryButton').click();
    await page.locator('#duplicatesViewButton').click();
}

function scan(state, generation = '1') {
    return { state, generation };
}

for (const theme of ['light', 'dark']) {
    test(`Duplicate refresh announces request and scan independently in ${theme} theme`, async ({ page }) => {
        await page.addInitScript(() => { window.EventSource = class extends EventTarget {}; });
        await page.reload();
        await page.evaluate(theme => applyTheme(theme), theme);
        let release;
        const held = new Promise(resolve => { release = resolve; });
        let posts = 0;
        const disposition = theme === 'dark' ? 'already_running' : 'accepted';
        const runningText = theme === 'dark' ? 'A duplicate index refresh is already running.' : 'Indexing duplicate media…';
        let refreshState = scan('idle', '0');
        await page.route('**/api/duplicates', route => route.fulfill({
            json: {
                groups: [{ byte_size: 10, items: [] }], pending_count: 0,
                unavailable_count: 0, refresh: refreshState,
            },
        }));
        await page.route('**/api/duplicates/refresh', async route => {
            posts++;
            await held;
            refreshState = scan('running');
            await route.fulfill({ status: 202, json: { disposition, refresh: refreshState } });
        });

        await openDuplicates(page);
        const button = page.getByRole('button', { name: 'Refresh duplicate index' });
        const status = page.locator('#duplicatesRefreshStatus');
        await expect(page.locator('.duplicate-group')).toHaveCount(1);
        await button.click();
        await expect(status).toHaveAttribute('role', 'status');
        await expect(status).toHaveText('Requesting index refresh…');
        await expect(button).toBeDisabled();
        await button.evaluate(element => element.click());
        await expect(page.locator('.duplicate-group')).toHaveCount(1);
        await page.locator('#historyViewButton').click();
        await expect(page.locator('#duplicatesPanel')).toBeHidden();
        release();
        await expect(status).toHaveText(runningText);
        await expect(page.locator('#duplicatesPanel')).toBeHidden();
        await expect(page.locator('#historyViewButton')).toBeFocused();
        await page.locator('#duplicatesViewButton').click();
        await expect(status).toHaveText(runningText);
        await expect(button).toBeDisabled();
        refreshState = scan('completed');
        await page.locator('#historyViewButton').click();
        await page.locator('#duplicatesViewButton').click();
        await expect(status).toHaveText('Duplicate index refresh completed.');
        await expect(button).toBeEnabled();
        expect(posts).toBe(1);
    });
}

for (const outcome of ['lost', 'malformed']) {
    test(`A ${outcome} refresh acknowledgement stays unconfirmed across reconnects`, async ({ page }) => {
        await page.addInitScript(() => {
            window.EventSource = class extends EventTarget {
                constructor() {
                    super();
                    window.testEventSource = this;
                }
            };
        });
        await page.reload();
        let posts = 0;
        let checks = 0;
        let job = scan('idle', '0');
        await page.route('**/api/duplicates', route => route.fulfill({
            json: { groups: [], pending_count: 0, unavailable_count: 0, refresh: job },
        }));
        await page.route('**/api/duplicates/refresh', async route => {
            if (route.request().method() === 'GET') {
                checks++;
                await route.fulfill({ json: { refresh: job } });
                return;
            }
            posts++;
            job = scan('running');
            if (outcome === 'lost') await route.abort();
            else await route.fulfill({ status: 202, json: { disposition: 'accepted' } });
        });

        await openDuplicates(page);
        const status = page.locator('#duplicatesRefreshStatus');
        await page.getByRole('button', { name: 'Refresh duplicate index' }).click();
        await expect(status).toHaveText('Refresh request not confirmed. Indexing duplicate media…');
        expect(checks).toBe(1);
        job = scan('failed');
        for (let index = 0; index < 3; index++) {
            await page.evaluate(() => window.testEventSource.dispatchEvent(new MessageEvent('ready', { data: '{}' })));
        }
        await expect(status).toHaveText('Refresh request not confirmed. Duplicate index refresh failed.');
        expect(checks).toBe(1);
        expect(posts).toBe(1);
        await page.getByRole('button', { name: 'Check index status' }).click();
        await expect.poll(() => checks).toBe(2);
        await expect(status).toHaveText('Refresh request not confirmed. Duplicate index refresh failed.');
    });
}

test('A stale acceptance keeps a newer scan result and a rejection clears inaccessible results', async ({ page }) => {
    let release;
    const held = new Promise(resolve => { release = resolve; });
    let requests = 0;
    let job = scan('idle', '0');
    await page.route('**/api/duplicates', route => route.fulfill({
        json: { groups: [{ byte_size: 10, items: [] }], pending_count: 0, unavailable_count: 0, refresh: job },
    }));
    await page.route('**/api/duplicates/refresh', async route => {
        if (++requests === 1) {
            await held;
            await route.fulfill({ status: 202, json: { disposition: 'accepted', refresh: scan('running') } });
        } else {
            await route.fulfill({ status: 403, json: { error: 'Access denied.' } });
        }
    });
    await openDuplicates(page);
    const status = page.locator('#duplicatesRefreshStatus');
    const button = page.getByRole('button', { name: 'Refresh duplicate index' });
    await expect(page.locator('.duplicate-group')).toHaveCount(1);
    await button.click();
    job = scan('completed');
    await page.locator('#historyViewButton').click();
    await page.locator('#duplicatesViewButton').click();
    await expect(status).toContainText('Duplicate index refresh completed.');
    release();
    await expect(status).toHaveText('Duplicate index refresh completed.');
    await expect(button).toBeEnabled();
    await button.click();
    await expect(status).toHaveText('Access denied.');
    await expect(page.locator('.duplicate-group')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Check index status' })).toBeHidden();
});

test('Signing out clears duplicate results and ignores a pending refresh acknowledgement', async ({ page }) => {
    let release;
    const held = new Promise(resolve => { release = resolve; });
    await page.route('**/api/duplicates', route => route.fulfill({
        json: { groups: [{ byte_size: 10, items: [] }], pending_count: 0, unavailable_count: 0, refresh: scan('idle', '0') },
    }));
    await page.route('**/api/duplicates/refresh', async route => {
        await held;
        await route.fulfill({ status: 202, json: { disposition: 'accepted', refresh: scan('running') } }).catch(() => {});
    });
    try {
        await openDuplicates(page);
        await expect(page.locator('.duplicate-group')).toHaveCount(1);
        await page.getByRole('button', { name: 'Refresh duplicate index' }).click();
        await expect(page.locator('#duplicatesRefreshStatus')).toHaveText('Requesting index refresh…');
        await page.request.post('/logout');
        await page.evaluate(() => checkPageSession());
        release();
        await expect(page).toHaveURL(/\/login$/);
        await expect(page.locator('.duplicate-group')).toHaveCount(0);
    } finally {
        release();
    }
});

test('A denial after leaving Duplicates fences pending acknowledgements and clears cached results', async ({ page }) => {
    await page.addInitScript(() => { window.EventSource = class extends EventTarget {}; });
    await page.reload();
    let releaseDenial;
    let releaseAcceptance;
    let denialStarted;
    const denialHeld = new Promise(resolve => { releaseDenial = resolve; });
    const acceptanceHeld = new Promise(resolve => { releaseAcceptance = resolve; });
    const denying = new Promise(resolve => { denialStarted = resolve; });
    let denyReads = false;
    await page.route('**/api/duplicates', async route => {
        if (denyReads) {
            denialStarted();
            await denialHeld;
            await route.fulfill({ status: 403, json: { error: 'Access denied.' } });
        } else {
            await route.fulfill({
                json: { groups: [{ byte_size: 10, items: [] }], pending_count: 0, unavailable_count: 0, refresh: scan('idle', '0') },
            });
        }
    });
    await page.route('**/api/duplicates/refresh', async route => {
        await acceptanceHeld;
        await route.fulfill({ status: 202, json: { disposition: 'accepted', refresh: scan('running') } });
    });
    try {
        await openDuplicates(page);
        const status = page.locator('#duplicatesRefreshStatus');
        await expect(page.locator('.duplicate-group')).toHaveCount(1);
        await page.getByRole('button', { name: 'Refresh duplicate index' }).click();
        await expect(status).toHaveText('Requesting index refresh…');
        denyReads = true;
        await page.locator('#historyViewButton').click();
        await page.locator('#duplicatesViewButton').click();
        await denying;
        await page.locator('#historyViewButton').click();
        releaseDenial();
        await expect(status).toHaveText('You no longer have permission to view duplicate media.');
        const accepted = page.waitForResponse(response => response.url().endsWith('/api/duplicates/refresh'));
        releaseAcceptance();
        expect((await accepted).status()).toBe(202);
        await page.locator('#duplicatesViewButton').click();
        await expect(status).toHaveText('You no longer have permission to view duplicate media.');
        await expect(page.locator('.duplicate-group')).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'Refresh duplicate index' })).toBeDisabled();
    } finally {
        releaseDenial();
        releaseAcceptance();
    }
});
