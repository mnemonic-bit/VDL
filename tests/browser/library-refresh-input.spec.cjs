const { performance } = require('node:perf_hooks');
const { test, expect } = require('@playwright/test');
const { reset, seed, refresh, openCurrent } = require('./support.cjs');

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

async function emitChange(page, change) {
    await page.evaluate(detail => {
        window.testEventSource.dispatchEvent(new MessageEvent('change', { data: JSON.stringify(detail) }));
    }, change);
}

test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
        window.EventSource = class extends EventTarget {
            constructor() {
                super();
                window.testEventSource = this;
            }
        };
    });
    await reset(page);
    await refresh(page);
});

const searchViews = [
    {
        name: 'Library',
        endpoint: '/api/library',
        input: '#historySearchInput',
        toggle: '#historySearchToggle',
        list: '#historyList',
        row: '#historyList [data-row-id]',
        open: async () => {},
    },
    {
        name: 'History',
        endpoint: '/api/history',
        input: '#attemptSearchInput',
        toggle: '#attemptSearchToggle',
        list: '#attemptHistoryList',
        row: '.attempt-row',
        open: async page => {
            await page.locator('#accountMenuButton').click();
            await page.locator('#attemptHistoryButton').click();
        },
    },
];

async function prepareSearch(page, view) {
    await seed(page, { id: 'alpha-match', title: 'Alpha match', status: 'finished' });
    await seed(page, { id: 'bravo-match', title: 'Bravo match', status: 'finished' });
    await refresh(page);
    await view.open(page);
    await expect(page.locator(view.row)).toHaveCount(2);
    await page.locator(view.toggle).click();
    const input = page.locator(view.input);
    await expect(input).toBeFocused();
    return input;
}

for (const view of searchViews) {
    test(`${view.name} submits one search after idle or Enter`, async ({ page }, testInfo) => {
        const input = await prepareSearch(page, view);
        // Focus arrives while the input is still expanding from zero width.
        await input.evaluate(element => Promise.all(
            element.getAnimations().map(animation => animation.finished.catch(() => {})),
        ));
        // Only explicit clock advances should count toward the idle deadline.
        await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
        await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
        const queries = [];
        page.on('request', request => {
            const url = new URL(request.url());
            if ([view.endpoint, '/api/current-downloads'].includes(url.pathname)) {
                queries.push([url.pathname, url.searchParams.get('filter')]);
            }
        });
        await page.evaluate(() => {
            window.searchWork = [];
            for (const name of ['renderDownloadCollections', 'renderAttemptHistorySnapshot',
                'matchesSearchFilter', 'fetchHistory', 'fetchAttemptHistory', 'fetchDownloadCollection']) {
                const original = window[name];
                window[name] = function (...args) {
                    window.searchWork.push(name);
                    return original.apply(this, args);
                };
            }
        });
        await input.evaluate(element => {
            window.searchInputEvents = [];
            for (const type of ['beforeinput', 'input']) {
                element.addEventListener(type, event => {
                    window.searchInputEvents.push({
                        type,
                        data: event.data,
                        value: element.value,
                        selection: [element.selectionStart, element.selectionEnd],
                        focused: document.activeElement === element,
                    });
                });
            }
        });
        try {
            for (const [index, character] of Array.from('Alpha').entries()) {
                if (index > 0) await page.clock.runFor(100);
                await page.keyboard.press(character);
            }
            await expect(input).toHaveValue('Alpha');
        } catch (error) {
            const events = await page.evaluate(() => window.searchInputEvents);
            await testInfo.attach('search-input-events', {
                body: JSON.stringify(events, null, 2),
                contentType: 'application/json',
            });
            throw error;
        }
        await page.clock.runFor(2499);
        expect(await page.evaluate(() => window.searchWork)).toEqual([]);
        expect(queries).toEqual([]);
        await expect(page.locator(view.row)).toHaveCount(2);
        await page.clock.runFor(1);
        await expect.poll(() => queries).toEqual([[view.endpoint, 'Alpha']]);
        await expect(page.locator(view.row)).toHaveCount(1);
        await expect(page.locator(view.row)).toContainText('Alpha match');

        await input.fill('Bravo');
        await expect(input).toHaveValue('Bravo');
        expect(queries).toEqual([[view.endpoint, 'Alpha']]);
        await input.press('Enter');
        await page.clock.runFor(100);
        await expect.poll(() => queries).toEqual([[view.endpoint, 'Alpha'], [view.endpoint, 'Bravo']]);
        await expect(page.locator(view.row)).toHaveCount(1);
        await expect(page.locator(view.row)).toContainText('Bravo match');
        await page.clock.runFor(3000);
        expect(queries).toEqual([[view.endpoint, 'Alpha'], [view.endpoint, 'Bravo']]);
    });
}

for (const view of searchViews) {
    test(`${view.name} refreshes the submitted search while a newer draft is being edited`, async ({ page }) => {
        const input = await prepareSearch(page, view);
        await page.locator(view.list).evaluate(list => {
            window.staleSearchResult = false;
            new MutationObserver(() => {
                window.staleSearchResult ||= list.textContent.includes('Alpha Bravo stale');
            }).observe(list, { childList: true, characterData: true, subtree: true });
        });
        const initial = deferred();
        const stale = deferred();
        const staleDelivered = deferred();
        const latest = deferred();
        const queries = [];
        await page.route(url => url.pathname === view.endpoint, async route => {
            const query = new URL(route.request().url()).searchParams.get('filter');
            const response = await route.fetch();
            queries.push(query);
            if (queries.length === 1) {
                await initial.promise;
            } else if (query === 'Alpha') {
                const snapshot = await response.json();
                snapshot.items.find(item => item.title === 'Alpha match').title = 'Alpha Bravo stale';
                await stale.promise;
                await route.fulfill({ response, json: snapshot });
                staleDelivered.resolve();
                return;
            } else if (query === 'Bravo') {
                await latest.promise;
            }
            await route.fulfill({ response });
        });
        try {
            await page.keyboard.insertText('Alpha');
            await input.press('Enter');
            await expect.poll(() => queries).toEqual(['Alpha']);

            await input.fill('Bravo');
            await input.press('Home');
            await input.press('ArrowRight');
            await emitChange(page, { reason: 'insert', id: 'alpha-match' });
            initial.resolve();
            await expect.poll(() => queries).toEqual(['Alpha', 'Alpha']);
            await expect(page.locator(view.row)).toHaveCount(1);
            await expect(page.locator(view.row)).toContainText('Alpha match');
            await expect(input).toBeFocused();
            await expect(input).toHaveValue('Bravo');
            expect(await input.evaluate(element => [element.selectionStart, element.selectionEnd])).toEqual([1, 1]);

            await input.press('Enter');
            await expect.poll(() => queries).toEqual(['Alpha', 'Alpha', 'Bravo']);
            stale.resolve();
            await staleDelivered.promise;
            await expect(page.getByText('Alpha Bravo stale')).toHaveCount(0);
            await expect(input).toBeFocused();
            await expect(input).toHaveValue('Bravo');
            expect(await input.evaluate(element => [element.selectionStart, element.selectionEnd])).toEqual([1, 1]);
            latest.resolve();
            await expect(page.locator(view.row)).toHaveCount(1);
            await expect(page.locator(view.row)).toContainText('Bravo match');
            expect(await page.evaluate(() => window.staleSearchResult)).toBe(false);
        } finally {
            initial.resolve();
            stale.resolve();
            latest.resolve();
        }
    });
}

function largeLibraryItems(template) {
    const formats = JSON.stringify(Array.from({ length: 45 }, (_, index) => ({
        format_id: String(index), ext: 'mp4', resolution: '1920x1080',
        height: 1080, fps: 30, vcodec: 'avc1.640028', acodec: 'mp4a.40.2',
        abr: 128, tbr: 2145, filesize: 25813184, format_note: '1080p',
        protocol: 'https', format: `${index} - 1920x1080 (1080p)`,
    })));
    return Array.from({ length: 2000 }, (_, index) => ({
        ...template, id: `video-${index}`, title: `Video ${index}`,
        filename: `video-${index}.mp4`, display_filename: `video-${index}.mp4`, formats,
    }));
}

async function prepareRefreshProbe(page) {
    await seed(page, { id: 'library-seed', status: 'finished' });
    await seed(page, { id: 'current-seed', status: 'downloading', progress: '1%', downloaded_bytes: 1, total_bytes: 100 });
    const snapshot = await (await page.request.get('/api/library?include_order=true')).json();
    const [current] = await (await page.request.get('/api/current-downloads')).json();
    const items = largeLibraryItems(snapshot.items[0]);
    let body = JSON.stringify({ ...snapshot, items: items.slice(0, 20) });
    let hold;
    await page.route(url => url.pathname === '/api/library' && !url.searchParams.get('filter'), async route => {
        const responseBody = body;
        if (hold) await hold.promise;
        await route.fulfill({ contentType: 'application/json', body: responseBody });
    });
    let progress = 1;
    await page.route('**/api/current-downloads', route =>
        route.fulfill({ json: [{ ...current, downloaded_bytes: progress, progress: `${progress}%` }] }));
    await page.route('**/api/assets/**', route => route.abort());
    await refresh(page);
    await expect(page.locator('#historyList [data-row-id]').first()).toBeVisible();

    let started;
    await page.exposeFunction('refreshProbeStarted', () => started?.resolve());
    await page.evaluate(() => {
        window.refreshProbe = { visibility: 0, playlists: 0, libraryProjections: 0, watch: null };
        const read = window.readCollection;
        window.readCollection = async function (url, ...args) {
            const snapshot = await read.call(this, url, ...args);
            if (new URL(url, location.href).pathname === window.refreshProbe.watch) {
                window.refreshProbe.watch = null;
                void window.refreshProbeStarted();
            }
            return snapshot;
        };
        const visibility = window.refreshVisibilityPresentations;
        window.refreshVisibilityPresentations = (...args) => {
            window.refreshProbe.visibility++;
            return visibility(...args);
        };
        const playlists = window.renderPlaylists;
        window.renderPlaylists = (...args) => {
            window.refreshProbe.playlists++;
            return playlists(...args);
        };
        const project = window.projectTagEntry;
        window.projectTagEntry = info => {
            if (String(info.id).startsWith('video-')) window.refreshProbe.libraryProjections++;
            return project(info);
        };
    });

    return {
        items,
        setLibraryItems(nextItems) { body = JSON.stringify({ ...snapshot, items: nextItems }); },
        holdLibrary() { hold = deferred(); },
        releaseLibrary() { hold?.resolve(); hold = null; },
        setProgress(percent) { progress = percent; },
        async watch(path) {
            started = deferred();
            await page.evaluate(watch => {
                window.refreshProbe = { visibility: 0, playlists: 0, libraryProjections: 0, watch };
            }, path);
            return started;
        },
        async startLibrary() {
            await page.evaluate(() => { window.libraryProbeRequest = fetchDownloadCollection('library'); });
        },
        async finishLibrary() {
            await page.evaluate(() => window.libraryProbeRequest);
        },
    };
}

async function nativeInteraction(page, kind) {
    if (kind === 'close') {
        await openCurrent(page);
        const drawer = page.locator('#currentDownloadsDrawer');
        const button = drawer.getByRole('button', { name: 'Close current downloads' });
        const box = await button.boundingBox();
        await button.evaluate(element => {
            window.closeClick = new Promise(resolve => {
                element.addEventListener('click', event => {
                    resolve({
                        time: performance.timeOrigin + performance.now(),
                        closed: !element.closest('dialog').open,
                        trusted: event.isTrusted,
                    });
                }, { once: true });
            });
        });
        return async () => {
            const start = performance.timeOrigin + performance.now();
            await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
            const click = await page.evaluate(() => window.closeClick);
            expect(click).toMatchObject({ closed: true, trusted: true });
            return click.time - start;
        };
    }

    const input = page.locator('#historySearchInput');
    if (!(await input.isVisible())) await page.locator('#historySearchToggle').click();
    await input.focus();
    const previous = await input.inputValue();
    await input.evaluate(element => {
        window.inputPaint = new Promise(resolve => {
            element.addEventListener('input', event => {
                requestAnimationFrame(() => requestAnimationFrame(() => {
                    resolve({
                        value: element.value, trusted: event.isTrusted,
                        time: performance.timeOrigin + performance.now(),
                    });
                }));
            }, { once: true });
        });
    });
    return async () => {
        const start = performance.timeOrigin + performance.now();
        await page.keyboard.insertText('V');
        const paint = await page.evaluate(() => window.inputPaint);
        expect(paint).toMatchObject({ value: previous + 'V', trusted: true });
        return paint.time - start;
    };
}

for (const kind of ['close', 'type']) {
    test(`can ${kind} during a large Library refresh and Current Downloads progress`, async ({ page }, testInfo) => {
        test.setTimeout(35_000);
        await page.emulateMedia({ reducedMotion: 'reduce' });
        const probe = await prepareRefreshProbe(page);

        const control = await nativeInteraction(page, kind);
        let controlLatency;
        probe.holdLibrary();
        try {
            const pending = page.waitForRequest(url => new URL(url.url()).pathname === '/api/library');
            await probe.startLibrary();
            await pending;
            controlLatency = await control();
            expect.soft(controlLatency, 'input latency with the Library HTTP response held (ms)').toBeLessThan(100);
        } finally {
            probe.releaseLibrary();
        }
        await probe.finishLibrary();

        const libraryInput = await nativeInteraction(page, kind);
        probe.setLibraryItems(probe.items);
        const libraryStart = await probe.watch('/api/library');
        await probe.startLibrary();
        await libraryStart.promise;
        const libraryLatency = await libraryInput();
        await probe.finishLibrary();
        expect.soft(libraryLatency, 'input latency during Library application (ms)').toBeLessThan(100);
        const libraryWork = await page.evaluate(() => window.refreshProbe);
        expect.soft(libraryWork.visibility, 'page-wide visibility refreshes per snapshot').toBeLessThanOrEqual(4);
        await expect(page.locator('#pagerInfo')).toContainText('2000 items');

        const currentInput = await nativeInteraction(page, kind);
        probe.setProgress(45);
        const currentStart = await probe.watch('/api/current-downloads');
        for (let index = 0; index < 8; index++) {
            await emitChange(page, { reason: 'update', id: 'current-seed' });
        }
        await currentStart.promise;
        const currentLatency = await currentInput();
        expect.soft(currentLatency, 'input latency during Current Downloads application (ms)').toBeLessThan(100);
        await testInfo.attach('Input latency (ms)', {
            body: JSON.stringify({ controlLatency, libraryLatency, currentLatency }),
            contentType: 'application/json',
        });
        await expect(page.locator('#activeList [data-row-id="current-seed"]')).toContainText('45%');
        const currentWork = await page.evaluate(() => window.refreshProbe);
        expect.soft(currentWork.libraryProjections).toBe(0);
        expect.soft(currentWork.playlists).toBe(0);

        if (kind === 'close') {
            await page.unroute('**/api/current-downloads');
            await seed(page, { id: 'current-seed', status: 'finished' });
            const finished = await (await page.request.get('/api/library?include_order=true')).json();
            probe.setLibraryItems([...finished.items, ...probe.items]);
            const playlists = page.waitForRequest('**/api/playlists');
            await emitChange(page, { reason: 'update', id: 'current-seed' });
            await expect(page.locator('#historyList [data-row-id="current-seed"]')).toBeVisible();
            await playlists;
            await expect(page.locator('#currentDownloadsButton')).toBeHidden();
        }
    });
}
