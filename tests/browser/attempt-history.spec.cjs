const { test, expect } = require('@playwright/test');
const { reset, seed, refresh, openSettings } = require('./support.cjs');

test.beforeEach(async ({ page }) => reset(page));

async function openHistory(page) {
    await page.locator('#accountMenuButton').click();
    await page.locator('#attemptHistoryButton').click();
    await expect(page.locator('#attemptHistoryPage')).toBeVisible();
}

async function filterHistory(page, value) {
    if (!(await page.locator('#attemptSearchInput').isVisible())) await page.locator('#attemptSearchToggle').click();
    await page.locator('#attemptSearchInput').fill(value);
    await page.locator('#attemptSearchInput').press('Enter');
}

test('Videos are the untabbed default; History owns Duplicates and restores Library search', async ({ page }) => {
    await seed(page, { id: 'video', status: 'finished', title: 'Blue bird', file: true });
    await seed(page, { id: 'failure', status: 'error', title: 'Red fish', progress: 'No access' });
    await refresh(page);
    await expect(page.locator('#tab-history [role="tablist"]')).toHaveCount(0);
    await expect(page.locator('#historyList [data-row-id]')).toHaveCount(1);
    await page.locator('#historySearchToggle').click();
    await page.locator('#historySearchInput').fill('Blue');
    await page.locator('#historySearchInput').press('Enter');
    await openHistory(page);
    await expect(page.locator('#tab-history')).toBeHidden();
    await expect(page.locator('.attempt-row')).toHaveCount(2);
    await expect(page.locator('#playbackModeControl')).toBeHidden();
    await filterHistory(page, 'status:error');
    await expect(page.locator('.attempt-row')).toHaveCount(1);
    await page.locator('#duplicatesViewButton').click();
    await expect(page.locator('#duplicatesPanel')).toBeVisible();
    await page.locator('#historyViewButton').click();
    await expect(page.locator('#attemptSearchInput')).toHaveValue('status:error');
    await page.locator('#historyBackButton').click();
    await expect(page.locator('#historySearchInput')).toHaveValue('Blue');
    await expect(page.locator('#historyList [data-row-id]')).toHaveCount(1);
    await openHistory(page);
    await expect(page.locator('#attemptSearchInput')).toHaveValue('status:error');
    await openSettings(page);
    await page.locator('#settingsBackButton').click();
    await expect(page.locator('#attemptHistoryPage')).toBeVisible();
});

test('finished attempts show the full source URL and disclose file metadata separately', async ({ page }) => {
    const url = 'https://fixture.invalid/videos/episode?v=Tom%27s&t=42';
    const filename = 'history-episode.mp4';
    await seed(page, {
        id: 'finished-metadata', status: 'finished', title: 'Finished episode',
        file: true, name: filename, filesize: 2048, resolution: '1080p', url,
    });
    await openHistory(page);

    const row = page.locator('.attempt-row');
    const details = row.locator('details');
    const summary = details.getByText('Details', { exact: true });
    await expect(row.getByText(url, { exact: true })).toBeVisible();
    for (const value of [filename, '2.0 KB', '1080p']) {
        await expect(row.getByText(value)).toBeHidden();
    }

    const sourceField = row.locator('.history-source-field');
    const sourceText = sourceField.getByText(url, { exact: true });
    const copyButton = row.getByRole('button', { name: /copy.*url/i });
    await expect(copyButton).toHaveCount(1);
    await expect(sourceField.getByRole('button', { name: 'Copy source URL' }).locator('use')).toHaveAttribute('href', '#i-copy');
    expect((await copyButton.boundingBox()).x).toBeGreaterThan((await sourceText.boundingBox()).x);
    await copyButton.click();
    await expect(row.getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
    await page.locator('#attemptSearchToggle').click();
    const search = page.locator('#attemptSearchInput');
    await search.press('ControlOrMeta+V');
    await expect(search).toHaveValue(url);
    await search.press('Escape');

    await summary.click();
    const metadata = details.locator('.attempt-details');
    await expect(metadata).toBeVisible();
    await expect(metadata).toContainText(filename);
    await expect(metadata).toContainText('2.0 KB');
    await expect(metadata).toContainText('1080p');
    const lineCount = await metadata.evaluate((element, values) => {
        const tops = new Set();
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
            const node = walker.currentNode;
            for (const value of values) {
                const start = node.data.indexOf(value);
                if (start < 0) continue;
                const range = document.createRange();
                range.setStart(node, start);
                range.setEnd(node, start + value.length);
                tops.add(Math.round(range.getBoundingClientRect().top));
            }
        }
        return tops.size;
    }, [filename, '2.0 KB', '1080p']);
    expect(lineCount).toBeGreaterThanOrEqual(2);
    await expect(details).not.toContainText(url);
    await expect(row.getByText(url, { exact: true })).toHaveCount(1);
    await summary.click();
    await expect(metadata).toBeHidden();

    await row.getByRole('button', { name: 'View in Library' }).click();
    const libraryRow = page.locator('#history-item-finished-metadata');
    await libraryRow.locator('.kebab-btn').click();
    await libraryRow.getByRole('button', { name: 'Info', exact: true }).click();
    const originalUrl = libraryRow.locator('.history-source-field');
    await expect(originalUrl.getByText(url, { exact: true })).toBeVisible();
    await expect(originalUrl.getByRole('button', { name: 'Copy original URL' }).locator('use')).toHaveAttribute('href', '#i-copy');
});

for (const viewport of [{ width: 1280, height: 800 }, { width: 375, height: 667 }]) {
    test(`History navigation stays in view while each tab scrolls at ${viewport.width}px`, async ({ page }) => {
        await page.setViewportSize(viewport);
        const count = 16;
        for (let index = 0; index < count; index++) {
            await seed(page, { id: `attempt-${index}`, status: 'error', title: `Download ${index}` });
        }
        const groups = Array.from({ length: count }, (_, index) => ({
            byte_size: 100,
            items: ['first', 'second'].map(member => ({
                id: `duplicate-${index}-${member}`, title: `Duplicate ${index} ${member}`,
            })),
        }));
        await page.route('**/api/duplicates', route => route.fulfill({ json: { groups } }));
        const logs = Array.from({ length: count }, (_, index) => ({
            id: count - index, created_at: 1793700000 - index, severity: 'info',
            component: 'Preview cache', message: `Updated preview ${index}`,
        }));
        await page.route('**/api/system/logs?*', route => route.fulfill({ json: {
            items: logs, page: 1, page_size: 50, total: count, pages: 1, snapshot_id: count,
        } }));
        await openHistory(page);

        const history = page.getByRole('region', { name: 'History', exact: true });
        const back = history.getByRole('button', { name: 'Back to Library' });
        const views = [
            { name: 'Download attempts', row: '.attempt-row' },
            { name: 'Duplicates', row: '.duplicate-group' },
            { name: 'Logs', row: '.system-log-entry' },
        ];
        const tabs = views.map(({ name }) => history.getByRole('tab', { name, exact: true }));
        const appHeader = page.locator('.app-header');
        const clickInPlace = async control => {
            const { x, y, width, height } = await control.boundingBox();
            await page.mouse.click(x + width / 2, y + height / 2);
        };

        for (const [index, { name, row }] of views.entries()) {
            if (index > 0) await clickInPlace(tabs[index]);
            await expect(tabs[index]).toHaveAttribute('aria-selected', 'true');
            const panel = history.getByRole('tabpanel', { name, exact: true });
            const rows = panel.locator(row);
            await expect(rows).toHaveCount(count);
            await rows.first().evaluate(element => element.scrollIntoView({ block: 'end' }));
            const initialTop = (await rows.first().boundingBox()).y;
            await rows.last().evaluate(element => element.scrollIntoView({ block: 'end' }));
            await expect.poll(async () => (await rows.first().boundingBox()).y).toBeLessThan(initialTop - 100);
            const header = await appHeader.boundingBox();
            for (const control of [back, ...tabs]) {
                await expect(control).toBeInViewport({ ratio: 1 });
                expect((await control.boundingBox()).y).toBeGreaterThanOrEqual(header.y + header.height);
            }
        }

        await clickInPlace(back);
        await expect(page.getByRole('region', { name: 'Library', exact: true })).toBeVisible();
    });
}

for (const colorScheme of ['light', 'dark']) {
    test(`History back button matches Settings and returns to Library in ${colorScheme} mode`, async ({ page }) => {
        await page.emulateMedia({ colorScheme });
        await openSettings(page);
        await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);

        const settingsBack = page.getByRole('button', { name: 'Back to videos', exact: true });
        const historyBack = page.getByRole('button', { name: 'Back to Library', exact: true });
        const library = page.getByRole('region', { name: 'Library', exact: true });
        const history = page.getByRole('region', { name: 'History', exact: true });
        const readStyles = (button, properties) => button.evaluate((element, names) => {
            const style = getComputedStyle(element);
            return Object.fromEntries(names.map(name => [name, style.getPropertyValue(name)]));
        }, properties);
        const buttonStyles = ['width', 'height', 'padding', 'border-radius', 'color', 'background-color', 'border-color'];
        const focusStyles = ['outline-color', 'outline-style', 'outline-width', 'outline-offset'];
        const iconStyles = ['width', 'height', 'transform'];

        const settingsDefault = await readStyles(settingsBack, buttonStyles);
        const settingsIcon = await readStyles(settingsBack.locator('svg'), iconStyles);
        await settingsBack.hover();
        const settingsHover = await readStyles(settingsBack, buttonStyles);
        await page.mouse.move(0, 0);
        await page.getByRole('searchbox', { name: 'Search settings' }).focus();
        await page.keyboard.press('Shift+Tab');
        await expect(settingsBack).toBeFocused();
        const settingsFocus = await readStyles(settingsBack, focusStyles);
        expect(settingsFocus['outline-style']).toBe('solid');
        await settingsBack.click();

        await openHistory(page);
        await expect(historyBack).toBeVisible();
        expect(await readStyles(historyBack, buttonStyles)).toEqual(settingsDefault);
        await expect(historyBack.locator('svg use')).toHaveAttribute('href', '#i-chevron');
        expect(await readStyles(historyBack.locator('svg'), iconStyles)).toEqual(settingsIcon);
        await historyBack.hover();
        expect(await readStyles(historyBack, buttonStyles)).toEqual(settingsHover);
        await historyBack.click();
        await expect(history).toBeHidden();
        await expect(library).toBeVisible();

        await openHistory(page);
        await page.keyboard.press('Shift+Tab');
        await expect(historyBack).toBeFocused();
        expect(await readStyles(historyBack, focusStyles)).toEqual(settingsFocus);
        await page.keyboard.press('Enter');
        await expect(history).toBeHidden();
        await expect(library).toBeVisible();
    });
}

test('attempt status tags show readable outcome colors in both themes', async ({ page }) => {
    await seed(page, { id: 'success', status: 'finished', title: 'Completed download' });
    await seed(page, { id: 'failure', status: 'error', title: 'Failed download' });
    await openHistory(page);

    const luminance = channels => channels.reduce((total, value, index) => {
        const channel = value / 255;
        const linear = channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
        return total + linear * [0.2126, 0.7152, 0.0722][index];
    }, 0);

    for (const colorScheme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme });
        await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
        for (const { title, label, dominantChannel } of [
            { title: 'Completed download', label: 'Finished', dominantChannel: 1 },
            { title: 'Failed download', label: 'Failed', dominantChannel: 0 },
        ]) {
            const tag = page.locator('.attempt-row').filter({ hasText: title }).locator('.attempt-status');
            await expect(tag).toHaveText(label);
            await expect(tag).toBeVisible();
            const { background, foreground } = await tag.evaluate(element => {
                const style = getComputedStyle(element);
                const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
                const readColor = color => {
                    context.clearRect(0, 0, 1, 1);
                    context.fillStyle = color;
                    context.fillRect(0, 0, 1, 1);
                    return Array.from(context.getImageData(0, 0, 1, 1).data);
                };
                return { background: readColor(style.backgroundColor), foreground: readColor(style.color) };
            });
            expect.soft(background[3], `${colorScheme} ${label} background opacity`).toBe(255);
            const backgroundChannels = background.slice(0, 3);
            expect.soft(backgroundChannels[dominantChannel], `${colorScheme} ${label} background hue`)
                .toBeGreaterThan(Math.max(...backgroundChannels.filter((_, index) => index !== dominantChannel)));
            const foregroundChannels = foreground.slice(0, 3);
            const [darker, lighter] = [luminance(backgroundChannels), luminance(foregroundChannels)].sort((a, b) => a - b);
            expect.soft((lighter + 0.05) / (darker + 0.05), `${colorScheme} ${label} contrast`).toBeGreaterThanOrEqual(4.5);
        }
    }
});

test('attempts stay in full width rows and only finished available media requests thumbnails', async ({ page }) => {
    // Keep an SSE refresh from fetching another History snapshot during the check.
    await page.evaluate(() => eventStream?.close());
    await refresh(page);
    let heldThumbnailState;
    let releaseLibrary;
    const libraryGate = new Promise(resolve => { releaseLibrary = resolve; });
    await page.route('**/api/library?*', async route => {
        const response = await route.fetch();
        const { items } = await response.json();
        const good = items.find(item => item.id === 'good');
        if (good) {
            heldThumbnailState = good.assets.thumbnail;
            await libraryGate;
        }
        await route.fulfill({ response });
    });
    const thumbnails = [];
    let historyRequests = 0;
    page.on('request', request => {
        const url = new URL(request.url());
        const { pathname } = url;
        if (pathname.startsWith('/api/thumbnail/')) thumbnails.push(url);
        if (pathname === '/api/history') historyRequests++;
    });
    await seed(page, { id: 'good', status: 'finished', title: 'Good', file: true, thumbnail: 'decodable' });
    await seed(page, { id: 'bad', status: 'error', title: 'Bad', progress: 'Diagnostic '.repeat(200) });
    await seed(page, { id: 'partial', status: 'downloading', title: 'Partial', file: true });
    const libraryRefresh = refresh(page);
    const thumbnail = page.locator('#attemptHistoryList img[data-asset-id="good"]');
    try {
        await expect.poll(() => heldThumbnailState).toBe('ready');
        await openHistory(page);
        await expect(page.locator('#tab-history')).toBeHidden();
        await expect(page.locator('.attempt-row')).toHaveCount(3);
        await expect(thumbnail).toHaveCount(1);
        expect(await thumbnail.getAttribute('src')).toBeNull();
        expect(thumbnails).toEqual([]);
    } finally {
        releaseLibrary();
        await libraryRefresh;
    }
    await expect(thumbnail).toHaveAttribute('src', /^\/api\/thumbnail\/good\?/);
    await expect.poll(() => thumbnail.evaluate(image => image.naturalWidth)).toBeGreaterThan(0);
    expect(thumbnails.map(url => url.href)).toContain(await thumbnail.evaluate(image => image.currentSrc));
    const bad = page.locator('.attempt-row').filter({ hasText: 'Bad' });
    const details = bad.locator('.attempt-details');
    for (const width of [1000, 375]) {
        await page.setViewportSize({ width, height: 850 });
        const boxes = await page.locator('.attempt-row').evaluateAll(rows => rows.map(row => {
            const box = row.getBoundingClientRect();
            return { left: box.left, width: box.width, top: box.top, bottom: box.bottom };
        }));
        expect(boxes[0].left).toBe(boxes[1].left);
        expect(boxes[0].width).toBe(boxes[1].width);
        expect(boxes[1].top).toBeGreaterThanOrEqual(boxes[0].bottom);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
        await expect(details).toBeHidden();
        await bad.locator('summary').click();
        await expect(details).toBeVisible();
        await expect(details).toContainText('Diagnostic');
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
        await bad.locator('summary').click();
    }
    await expect(page.locator('#attemptHistoryMain')).toBeVisible();
    expect(historyRequests).toBe(1);
    expect(thumbnails.every(url => url.pathname === '/api/thumbnail/good')).toBeTruthy();
});

test('SSE preserves Details and focus while live progress and completion reconcile', async ({ page }) => {
    await seed(page, { id: 'live', status: 'downloading', title: 'Live', progress: '10%', speed: 1000, eta: 12 });
    await openHistory(page);
    const row = page.locator('.attempt-row');
    await expect(row).toContainText('10%');
    await row.locator('summary').click();
    await row.locator('summary').focus();
    await seed(page, { id: 'live', status: 'downloading', progress: '70%' });
    await expect(row).toContainText('70%');
    await expect(row.locator('details')).toHaveAttribute('open', '');
    await expect(row.locator('summary')).toBeFocused();
    await seed(page, { id: 'live', status: 'finished', file: true });
    await expect(row).toContainText('Finished');
    await expect(row.getByRole('button', { name: 'View in Library' })).toBeVisible();
    await expect(page.locator('#historyList [data-row-id="live"]')).toHaveCount(1);
    await row.getByRole('button', { name: 'View in Library' }).click();
    await expect(page.locator('#history-item-live')).toBeVisible();
});

test('filter and pagination are independent, quote aware, and keyboard accessible', async ({ page }) => {
    for (let index = 0; index < 22; index++) await seed(page, {
        id: `log-${index}`, status: 'error', title: `Blue bird ${index}`, progress: 'Remote refusal',
    });
    await seed(page, { id: 'different', status: 'error', title: 'Other', progress: 'Elsewhere' });
    await openHistory(page);
    await filterHistory(page, '"blue bird" refusal status:error');
    await expect(page.locator('#attemptHistoryStatus')).toHaveText('22 attempts');
    await expect(page.locator('.attempt-row')).toHaveCount(20);
    await page.locator('#attemptPageNext').click();
    await expect(page.locator('.attempt-row')).toHaveCount(2);
    await expect(page.locator('#attemptPageInfo')).toContainText('Page 2');
    await filterHistory(page, 'nonexistent');
    await expect(page.locator('#attemptHistoryStatus')).toHaveText('No attempts match this filter.');
    await page.locator('#attemptSearchInput').press('Escape');
    await expect(page.locator('#attemptSearchToggle')).toBeFocused();
    await expect(page.locator('#attemptHistoryStatus')).toHaveText('23 attempts');
    await page.locator('#historyViewButton').focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('#duplicatesViewButton')).toBeFocused();
    await expect(page.locator('#duplicatesPanel')).toBeVisible();
    await page.keyboard.press('Home');
    await expect(page.locator('#historyViewButton')).toBeFocused();
});

test('removed media retains its outcome and Clear History leaves videos and current work', async ({ page }) => {
    await seed(page, { id: 'removed', status: 'finished', title: 'Removed video', file: true });
    await seed(page, { id: 'kept', status: 'finished', title: 'Kept video', file: true });
    await seed(page, { id: 'active', status: 'downloading', title: 'Active video' });
    await openHistory(page);
    await page.request.post('/api/remove/removed');
    const removed = page.locator('.attempt-row').filter({ hasText: 'Removed video' });
    await expect(removed).toContainText('Media removed');
    await expect(removed).toContainText('Finished');
    await expect(removed.locator('img')).toHaveCount(0);
    await expect(removed.getByRole('button', { name: 'View in Library' })).toHaveCount(0);
    await openSettings(page);
    page.once('dialog', dialog => {
        expect(dialog.message()).toContain('Library videos and files will be kept');
        dialog.accept();
    });
    await page.getByRole('button', { name: 'Clear History', exact: true }).click();
    await page.locator('#settingsBackButton').click();
    await expect(page.locator('.attempt-row')).toHaveCount(1);
    await expect(page.locator('.attempt-row')).toContainText('Active video');
    expect((await page.request.get('/api/file/kept')).ok()).toBeTruthy();
});
