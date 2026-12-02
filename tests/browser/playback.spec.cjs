const { test, expect } = require('@playwright/test');
const { reset, seed, refresh, switchAccount, holdNativeMedia } = require('./support.cjs');

test.beforeEach(async ({ page }) => reset(page));

test('Debug correlates built-in and new-tab playback with the first media body', async ({ page }) => {
    const id = 'diagnostic-player';
    await seed(page, { id, status: 'finished', name: `${id}.webm`, media_fixture: 'crossfade' });
    const preferenceResponse = await page.request.post('/api/preferences', { data: { log_level: 'debug' } });
    expect(preferenceResponse.ok()).toBe(true);
    await expect.poll(() => page.evaluate(() => mediaDiagnosticsEnabled)).toBe(true);
    await refresh(page);
    const play = page.locator(`[data-row-id="${id}"]`).getByRole('button', { name: 'Play', exact: true });

    async function events() {
        const response = await page.request.get('/api/system/logs?severity=debug');
        const { items } = await response.json();
        return items.filter(row => row.data.download_id === id && row.event_type.startsWith('video_')).reverse();
    }

    let releaseMedia;
    const heldMedia = new Promise(resolve => { releaseMedia = resolve; });
    const mediaPattern = `**/api/file/${id}?media_channel=*`;
    await page.route(mediaPattern, async route => {
        await heldMedia;
        await route.continue();
    });
    await play.press('Enter');
    let shown;
    try {
        await expect.poll(async () => (await events()).map(row => row.event_type)).toEqual(['video_clicked']);
        shown = (await events())[0];
    } finally {
        releaseMedia();
    }
    await expect.poll(async () => (await events()).map(row => row.event_type))
        .toEqual(['video_clicked', 'video_delivery_started']);
    await expect.poll(() => page.locator('#playerVideo').evaluate(video => video.readyState)).toBeGreaterThan(0);
    const src = await page.locator('#playerVideo source').getAttribute('src');
    const seek = await page.request.get(src, { headers: { Range: 'bytes=5-14' } });
    expect(seek.status()).toBe(206);
    expect((await events()).map(row => row.data.interaction_id))
        .toEqual([shown.data.interaction_id, shown.data.interaction_id]);
    await page.unroute(mediaPattern);
    const saved = await page.request.post('/api/preferences', { data: { player_mode: 'new_tab' } });
    expect(saved.ok()).toBe(true);
    await page.reload();
    await expect.poll(() => page.evaluate(() => [mediaDiagnosticsEnabled, playerMode])).toEqual([true, 'new_tab']);
    const [tab] = await Promise.all([page.waitForEvent('popup'), play.press('Enter')]);
    try {
        await expect(tab).toHaveURL(new RegExp(`/api/play-video/${id}/[a-f0-9]{32}$`));
        await expect(tab.locator('video')).toHaveAttribute('src', `/api/file/${id}`);
        await expect(tab.getByRole('link', { name: 'Download video' })).toBeVisible();
        await expect.poll(() => tab.locator('video').evaluate(video => video.readyState)).toBeGreaterThan(0);
        await expect.poll(async () => (await events()).map(row => row.event_type))
            .toEqual(['video_clicked', 'video_delivery_started', 'video_clicked', 'video_delivery_started']);
        const rows = await events();
        expect(rows[2].data.interaction_id).not.toBe(shown.data.interaction_id);
        expect(rows[2].data.interaction_id).toBe(rows[3].data.interaction_id);
    } finally {
        await tab.close();
    }
});

async function installFullscreenHarness(page) {
    await page.addInitScript(() => {
        Object.defineProperty(document, 'fullscreenElement', {
            configurable: true,
            get: () => window.__fullscreenElement || null,
        });
        Element.prototype.requestFullscreen = function requestFullscreen() {
            window.__fullscreenRequests = (window.__fullscreenRequests || 0) + 1;
            window.__fullscreenElement = this;
            document.dispatchEvent(new Event('fullscreenchange'));
            return Promise.resolve();
        };
        window.__browserEscapeFullscreen = () => {
            window.__fullscreenElement = null;
            document.dispatchEvent(new Event('fullscreenchange'));
        };
    });
}

async function installMediaHarness(page, { denyFirstPlay = false } = {}) {
    await holdNativeMedia(page);
    await page.evaluate(({ denyFirst }) => {
        window.__playerPlayAttempts = 0;
        HTMLMediaElement.prototype.load = function load() {};
        HTMLMediaElement.prototype.pause = function pause() {};
        HTMLMediaElement.prototype.play = function play() {
            if (this.id !== 'playerVideo') return Promise.resolve();
            window.__playerPlayAttempts += 1;
            if (denyFirst && window.__playerPlayAttempts === 1) {
                return Promise.reject(new DOMException(
                    'User activation is required', 'NotAllowedError',
                ));
            }
            queueMicrotask(() => this.dispatchEvent(new Event('playing')));
            return Promise.resolve();
        };
    }, { denyFirst: denyFirstPlay });
}

async function startEndlessFromCard(page, id) {
    const card = page.locator(`[data-row-id="${id}"]`);
    await expect(card).not.toHaveClass(/item-fade-in/);
    await card.locator('.kebab-btn').click();
    await expect(card.getByRole('button', { name: 'Play All', exact: true })).toBeVisible();
    await card.getByRole('button', { name: 'Play All' }).click();
    await expect.poll(() => page.evaluate(() => endlessPlayback.sessionId)).not.toBeNull();
}

async function expectMainPlaybackMode(page, name, icon) {
    const button = page.locator('#endlessPlaybackButton');
    await expect(button).toHaveAttribute('aria-label', name);
    await expect(button).toContainText(name);
    await expect(button.locator('use')).toHaveAttribute('href', `#i-${icon}`);
    await expect(button).toHaveAttribute('title', new RegExp(name.startsWith('Shuffle') ? 'Shuffle' : 'Library'));
}

async function choosePlaybackMode(page, name) {
    await page.getByRole('button', { name: 'Choose playback mode' }).click();
    await page.locator('#playbackModeMenu').getByRole('menuitem', { name, exact: true }).click();
}

async function observeNextOverlayEscape(page) {
    await page.evaluate(() => {
        window.__overlayEscape = null;
        window.addEventListener('keydown', event => {
            if (event.key !== 'Escape') return;
            const video = document.getElementById('playerVideo');
            window.__overlayEscape = {
                defaultPrevented: event.defaultPrevented,
                trusted: event.isTrusted,
                overlayOpen: document.getElementById('playerBackdrop').classList.contains('open'),
                paused: video.paused,
                sources: video.querySelectorAll('source').length,
            };
        }, { once: true });
    });
}

test('overlay playback assigns MIME, supports Range, and Escape closes it', async ({ page }) => {
    await seed(page, { id: 'play0001', status: 'finished', file: true, name: 'fixture.mp4' });
    await refresh(page);
    await page.locator('[data-row-id="play0001"]').getByRole('button', { name: 'Play', exact: true }).click();
    await expect(page.locator('#playerBackdrop')).toHaveClass(/open/);
    await expect(page.locator('#playerVideo source')).toHaveAttribute('type', 'video/mp4');
    const range = await page.request.get('/api/file/play0001', { headers: { Range: 'bytes=10-19' } });
    expect(range.status()).toBe(206);
    expect((await range.body()).length).toBe(10);
    await observeNextOverlayEscape(page);
    await page.keyboard.press('Escape');
    await expect(page.locator('#playerBackdrop')).not.toHaveClass(/open/);
    expect(await page.evaluate(() => window.__overlayEscape)).toEqual({
        defaultPrevented: true,
        trusted: true,
        overlayOpen: false,
        paused: true,
        sources: 0,
    });
});

test('overlay Escape is consumed from player controls but respects an already handled key', async ({ page }) => {
    await holdNativeMedia(page);
    await seed(page, { id: 'escape-controls', status: 'finished', file: true });
    await refresh(page);
    const play = page.locator('[data-row-id="escape-controls"]')
        .getByRole('button', { name: 'Play', exact: true });
    for (const selector of ['#playerContainer', '#playerPlayPause', '#playerSeek',
        '#playerVolume', '.player-close']) {
        await play.click();
        // The fixture has no decodable metadata; expose a seekable timeline
        // so Escape is exercised with the actual seek control focused.
        await page.locator('#playerVideo').evaluate(video => {
            Object.defineProperties(video, {
                duration: { configurable: true, value: 60 },
                readyState: { configurable: true, value: 1 },
                seekable: { configurable: true, value: { length: 1, start: () => 0, end: () => 60 } },
            });
            video.dispatchEvent(new Event('loadedmetadata'));
        });
        if (selector === '#playerVolume') await page.locator('#playerMute').focus();
        await page.locator(selector).focus();
        await expect(page.locator(selector)).toBeFocused();
        await observeNextOverlayEscape(page);
        await page.keyboard.press('Escape');
        expect(await page.evaluate(() => window.__overlayEscape), selector).toEqual({
            defaultPrevented: true, trusted: true, overlayOpen: false, paused: true, sources: 0,
        });
    }

    await play.click();
    await page.locator('#playerPlayPause').evaluate(button => {
        button.addEventListener('keydown', event => {
            if (event.key === 'Escape') event.preventDefault();
        }, { once: true });
        button.focus();
    });
    await observeNextOverlayEscape(page);
    await page.keyboard.press('Escape');
    expect(await page.evaluate(() => window.__overlayEscape)).toMatchObject({
        defaultPrevented: true, trusted: true, overlayOpen: true, sources: 1,
    });
});

test('Escape without an open application layer retains the browser default action', async ({ page }) => {
    await observeNextOverlayEscape(page);
    await page.keyboard.press('Escape');
    expect(await page.evaluate(() => window.__overlayEscape)).toEqual({
        defaultPrevented: false, trusted: true, overlayOpen: false, paused: true, sources: 0,
    });
});

test('Escape closes playback that started in full screen', async ({ page }) => {
    await installFullscreenHarness(page);
    await page.request.post('/__test__/preferences', {
        data: { start_fullscreen: 'true' },
    });
    await seed(page, {
        id: 'play-fullscreen', status: 'finished', file: true, name: 'fixture.mp4',
    });
    await page.reload();
    await page.locator('[data-row-id="play-fullscreen"]')
        .getByRole('button', { name: 'Play', exact: true }).click();

    await expect.poll(() => page.evaluate(() => document.fullscreenElement?.id || null))
        .toBe('playerContainer');
    await page.evaluate(() => window.__browserEscapeFullscreen());

    await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();
    await expect(page.locator('#playerBackdrop')).not.toHaveClass(/open/);
    await expect(page.locator('#playerVideo source')).toHaveCount(0);
    expect(await page.locator('#playerVideo').evaluate(video => video.paused)).toBe(true);
});

test('Escape returns manually entered full screen to overlay playback', async ({ page }) => {
    await installFullscreenHarness(page);
    await seed(page, {
        id: 'play-overlay', status: 'finished', file: true, name: 'fixture.mp4',
    });
    await page.reload();
    await page.locator('[data-row-id="play-overlay"]')
        .getByRole('button', { name: 'Play', exact: true }).click();
    await page.locator('#playerContainer').evaluate(player => player.requestFullscreen());
    await page.evaluate(() => window.__browserEscapeFullscreen());

    await expect(page.locator('#playerBackdrop')).toHaveClass(/open/);
    await expect(page.locator('#playerVideo source')).toHaveCount(1);
});

test('player keyboard shortcuts toggle playback and enter full screen', async ({ page }) => {
    await installFullscreenHarness(page);
    await seed(page, {
        id: 'player-shortcuts', status: 'finished', file: true, name: 'fixture.mp4',
    });
    await page.reload();
    await page.evaluate(() => {
        window.__shortcutPaused = true;
        window.__shortcutPlayCalls = 0;
        window.__shortcutPauseCalls = 0;
        Object.defineProperty(HTMLMediaElement.prototype, 'paused', {
            configurable: true,
            get() { return window.__shortcutPaused; },
        });
        HTMLMediaElement.prototype.play = function play() {
            if (this.id !== 'playerVideo') return Promise.resolve();
            window.__shortcutPaused = false;
            window.__shortcutPlayCalls += 1;
            return Promise.resolve();
        };
        HTMLMediaElement.prototype.pause = function pause() {
            if (this.id !== 'playerVideo') return;
            window.__shortcutPaused = true;
            window.__shortcutPauseCalls += 1;
        };
    });
    await page.locator('[data-row-id="player-shortcuts"]')
        .getByRole('button', { name: 'Play', exact: true }).click();
    await page.evaluate(() => {
        window.__shortcutPaused = true;
        window.__shortcutPlayCalls = 0;
        window.__shortcutPauseCalls = 0;
    });

    await page.keyboard.press('Space');
    expect(await page.evaluate(() => window.__shortcutPaused)).toBe(false);
    expect(await page.evaluate(() => window.__shortcutPlayCalls)).toBe(1);

    await page.keyboard.press('Space');
    expect(await page.evaluate(() => window.__shortcutPaused)).toBe(true);
    expect(await page.evaluate(() => window.__shortcutPauseCalls)).toBe(1);

    await page.keyboard.press('f');
    await expect.poll(() => page.evaluate(() => document.fullscreenElement?.id || null))
        .toBe('playerContainer');
    expect(await page.evaluate(() => window.__fullscreenRequests)).toBe(1);

    await page.keyboard.press('Space');
    expect(await page.evaluate(() => window.__shortcutPaused)).toBe(false);
    expect(await page.evaluate(() => window.__shortcutPlayCalls)).toBe(2);

    await page.keyboard.press('f');
    expect(await page.evaluate(() => window.__fullscreenRequests)).toBe(1);
});

test('overlay shows its title and keeps controls reachable while media is unavailable', async ({ page }) => {
    await seed(page, { id: 'player-ui', status: 'finished', file: true,
        name: 'fixture.mp4', title: 'Player interface' });
    await refresh(page);
    await page.locator('[data-row-id="player-ui"]').getByRole('button', { name: 'Play', exact: true }).click();

    await expect(page.locator('#playerTitle')).toHaveText('fixture.mp4');
    await expect(page.locator('#playerControls')).toBeVisible();
    const close = page.getByRole('button', { name: 'Close player', exact: true });
    await expect(close).toBeVisible();
    await expect(close).toHaveCSS('opacity', '1');
    await close.focus();
    await expect(close).toBeFocused();
    await close.click();
    await expect(page.locator('#playerBackdrop')).not.toHaveClass(/open/);
});

test('new-tab player mode opens the stored file endpoint', async ({ page }) => {
    await page.request.post('/__test__/preferences', { data: { player_mode: 'new_tab' } });
    await seed(page, { id: 'playtab1', status: 'finished', file: true, name: 'fixture.webm' });
    await page.reload();
    await page.evaluate(() => {
        window.__opened = null;
        window.open = (...args) => { window.__opened = args; };
    });
    await page.locator('[data-row-id="playtab1"]').getByRole('button', { name: 'Play', exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.__opened)).not.toBeNull();
    expect((await page.evaluate(() => window.__opened))[0]).toBe('/api/file/playtab1');
});

test('endless playback advances once on the same video node and does not count automatic views', async ({ page }) => {
    await installMediaHarness(page);
    await seed(page, {
        id: 'endless-old', status: 'finished', file: true, name: 'old.mp4',
        title: 'Older video',
    });
    await seed(page, {
        id: 'endless-new', status: 'finished', file: true, name: 'new.mp4',
        title: 'Newer video',
    });
    await refresh(page);
    await page.evaluate(() => { window.__endlessVideoNode = document.getElementById('playerVideo'); });

    await startEndlessFromCard(page, 'endless-new');
    await expect(page.locator('#playerVideo source'))
        .toHaveAttribute('src', '/api/file/endless-new');
    await page.locator('#playerVideo').evaluate(video => video.dispatchEvent(new Event('ended')));
    await expect(page.locator('#playerVideo source'))
        .toHaveAttribute('src', '/api/file/endless-old');
    expect(await page.evaluate(() => (
        window.__endlessVideoNode === document.getElementById('playerVideo')
    ))).toBe(true);

    await expect.poll(async () => {
        const rows = await (await page.request.get('/api/library')).json();
        return Object.fromEntries(rows.map(row => [row.id, row.view_count]));
    }).toEqual({ 'endless-new': 1, 'endless-old': 0 });
});

test('Play All split button keeps its direct action and exposes an accessible menu', async ({ page }) => {
    await installMediaHarness(page);
    await seed(page, {
        id: 'split-play', status: 'finished', file: true, name: 'split.mp4',
    });
    await refresh(page);

    const toggle = page.getByRole('button', { name: 'Choose playback mode' });
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const menu = page.locator('#playbackModeMenu');
    await expect(menu.getByRole('menuitem')).toHaveCount(3);
    await expect(menu.getByRole('menuitem')).toHaveText(['Play All', 'Shuffle', 'Shuffle Clips']);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('End');
    await expect(menu.getByRole('menuitem', { name: 'Shuffle Clips', exact: true })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(toggle).toBeFocused();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');

    await page.locator('#endlessPlaybackButton').click();
    await expect.poll(() => page.evaluate(() => endlessPlayback.sessionId)).not.toBeNull();
    expect(await page.evaluate(() => endlessPlayback.mode)).toBe('sequential');
});

test('split button remembers explicit Shuffle and Play All starts across reloads', async ({ page }) => {
    await installMediaHarness(page);
    await seed(page, { id: 'mode-one', status: 'finished', file: true, name: 'one.mp4' });
    await seed(page, { id: 'mode-two', status: 'finished', file: true, name: 'two.mp4' });
    await refresh(page);

    const requests = [];
    page.on('request', request => {
        if (request.url().endsWith('/api/playback-sessions') && request.method() === 'POST') {
            requests.push(request.postDataJSON());
        }
    });
    await expectMainPlaybackMode(page, 'Play All', 'play');
    await choosePlaybackMode(page, 'Shuffle');
    await expect.poll(() => requests.length).toBe(1);
    expect(requests[0]).toEqual({ mode: 'shuffle' });
    await expectMainPlaybackMode(page, 'Shuffle', 'shuffle');
    await page.setViewportSize({ width: 420, height: 720 });
    await expect(page.locator('#endlessPlaybackButton span')).toBeHidden();
    await expect(page.locator('#endlessPlaybackButton')).toHaveAttribute('aria-label', 'Shuffle');
    await page.setViewportSize({ width: 1280, height: 720 });

    await page.reload();
    await installMediaHarness(page);
    await expectMainPlaybackMode(page, 'Shuffle', 'shuffle');
    await page.locator('#endlessPlaybackButton').click();
    await expect.poll(() => requests.length).toBe(2);
    expect(requests[1]).toEqual({ mode: 'shuffle' });
    await page.keyboard.press('Escape');

    await choosePlaybackMode(page, 'Play All');
    await expect.poll(() => requests.length).toBe(3);
    expect(requests[2].mode).toBe('sequential');
    await expectMainPlaybackMode(page, 'Play All', 'play');
    await page.keyboard.press('Escape');

    await page.locator('#historySearchToggle').click();
    await page.locator('#historySearchInput').fill('one');
    await page.locator('#historySearchInput').press('Enter');
    await expect(page.locator('#historyList [data-row-id]')).toHaveCount(1);
    await page.locator('#endlessPlaybackButton').click();
    await expect.poll(() => requests.length).toBe(4);
    expect(requests[3]).toMatchObject({ mode: 'sequential', filter: 'one', start_download_id: 'mode-one' });
});

test('remembered mode controls main-button availability without switching modes', async ({ page }) => {
    await seed(page, { id: 'mode-available', status: 'finished', file: true, name: 'video.mp4' });
    await refresh(page);
    await page.locator('#historySearchToggle').click();
    await page.locator('#historySearchInput').fill('zzzzmissing');
    await page.locator('#historySearchInput').press('Enter');
    await expect(page.locator('#historyList [data-row-id]')).toHaveCount(0);

    const main = page.locator('#endlessPlaybackButton');
    const toggle = page.getByRole('button', { name: 'Choose playback mode' });
    await expectMainPlaybackMode(page, 'Play All', 'play');
    await expect(main).toBeDisabled();
    await expect(toggle).toBeEnabled();
    await toggle.click();
    await expect(page.locator('#playbackMenuPlayAll')).toBeDisabled();
    await expect(page.locator('#playbackMenuShuffle')).toBeEnabled();
    await toggle.click();
    await expectMainPlaybackMode(page, 'Play All', 'play');

    await choosePlaybackMode(page, 'Shuffle');
    await expectMainPlaybackMode(page, 'Shuffle', 'shuffle');
    await expect(main).toBeEnabled();
    await page.keyboard.press('Escape');
    await page.locator('#historySearchInput').fill('video');
    await page.locator('#historySearchInput').press('Enter');
    await expect(page.locator('#historyList [data-row-id]')).toHaveCount(1);
    await choosePlaybackMode(page, 'Play All');
    await expectMainPlaybackMode(page, 'Play All', 'play');
    await page.keyboard.press('Escape');
    await page.locator('#historySearchInput').fill('zzzzmissing');
    await page.locator('#historySearchInput').press('Enter');
    await expect(main).toBeDisabled();
    await expect(toggle).toBeEnabled();
});

test('failed Shuffle start keeps the chosen mode for a later main-button retry', async ({ page }) => {
    await seed(page, { id: 'mode-failure', status: 'finished', file: true, name: 'failure.mp4' });
    await refresh(page);
    let attempts = 0;
    await page.route('**/api/playback-sessions', async route => {
        if (route.request().method() !== 'POST') return route.continue();
        attempts += 1;
        if (attempts === 1) {
            return route.fulfill({
                status: 400,
                contentType: 'application/json',
                body: JSON.stringify({ code: 'no_shuffle_candidates', error: 'No videos meet Shuffle settings.' }),
            });
        }
        return route.continue();
    });

    await choosePlaybackMode(page, 'Shuffle');
    await expect.poll(() => attempts).toBe(1);
    await expectMainPlaybackMode(page, 'Shuffle', 'shuffle');
    await page.keyboard.press('Escape');
    await page.locator('#endlessPlaybackButton').click();
    await expect.poll(() => attempts).toBe(2);
    await expect.poll(() => page.evaluate(() => endlessPlayback.mode)).toBe('shuffle');
});

test('malformed and unavailable browser storage do not prevent explicit playback', async ({ page }) => {
    await seed(page, { id: 'mode-storage', status: 'finished', file: true, name: 'storage.mp4' });
    await refresh(page);
    await page.evaluate(() => {
        const id = document.getElementById('playbackModeControl').dataset.userId;
        localStorage.setItem(`playback-mode-user-${id}`, 'obsolete-mode');
    });
    await page.reload();
    await expectMainPlaybackMode(page, 'Play All', 'play');

    await page.addInitScript(() => {
        const getItem = Storage.prototype.getItem;
        const setItem = Storage.prototype.setItem;
        Storage.prototype.getItem = function guardedGet(key) {
            if (String(key).startsWith('playback-mode-user-')) throw new Error('Storage blocked');
            return getItem.call(this, key);
        };
        Storage.prototype.setItem = function guardedSet(key, value) {
            if (String(key).startsWith('playback-mode-user-')) throw new Error('Storage blocked');
            return setItem.call(this, key, value);
        };
    });
    await page.reload();
    await expectMainPlaybackMode(page, 'Play All', 'play');
    await choosePlaybackMode(page, 'Shuffle');
    await expectMainPlaybackMode(page, 'Shuffle', 'shuffle');
    await expect.poll(() => page.evaluate(() => endlessPlayback.mode)).toBe('shuffle');
    await page.reload();
    await expectMainPlaybackMode(page, 'Play All', 'play');
});

test('playback mode is scoped to account and survives sign-out on this browser', async ({ page }) => {
    await seed(page, { id: 'mode-account', status: 'finished', file: true, name: 'account.mp4' });
    await refresh(page);
    const username = `mode-user-${Date.now()}`;
    const password = 'browser-mode-password';
    const created = await page.request.post('/api/users', {
        data: { username, password, role: 'normal' },
    });
    expect(created.status()).toBe(201);

    await choosePlaybackMode(page, 'Shuffle');
    await expectMainPlaybackMode(page, 'Shuffle', 'shuffle');
    await page.keyboard.press('Escape');
    await expect(page.locator('#playerBackdrop')).not.toHaveClass(/open/);
    await switchAccount(page, username, password);
    await expectMainPlaybackMode(page, 'Play All', 'play');

    await switchAccount(page, 'admin', 'browser-test-password');
    await expectMainPlaybackMode(page, 'Shuffle', 'shuffle');
    await page.request.delete(`/api/users/${(await created.json()).id}`);
});

test('Shuffle ignores History search and hands off randomly in the same player', async ({ page }) => {
    await installMediaHarness(page);
    for (const [id, title] of [['shuffle-one', 'First'], ['shuffle-two', 'Second']]) {
        await seed(page, {
            id, title, status: 'finished', file: true, name: `${id}.mp4`,
            resolution: '1080p', duration_seconds: 600,
            media_metadata_probed: true,
        });
    }
    await refresh(page);
    await page.locator('#historySearchToggle').click();
    await page.locator('#historySearchInput').fill('no title matches this');
    await page.locator('#historySearchInput').press('Enter');
    await expect(page.locator('#historyList [data-row-id]')).toHaveCount(0);

    let createBody = null;
    page.on('request', request => {
        if (request.url().endsWith('/api/playback-sessions')
                && request.method() === 'POST') createBody = request.postDataJSON();
    });
    await page.getByRole('button', { name: 'Choose playback mode' }).click();
    await page.locator('#playbackModeMenu')
        .getByRole('menuitem', { name: 'Shuffle', exact: true }).click();
    await expect.poll(() => page.evaluate(() => endlessPlayback.sessionId)).not.toBeNull();
    expect(createBody).toEqual({ mode: 'shuffle' });
    expect(await page.evaluate(() => endlessPlayback.mode)).toBe('shuffle');
    const firstSource = await page.locator('#playerVideo source').getAttribute('src');

    await page.locator('#playerVideo').evaluate(video => {
        video.dispatchEvent(new Event('ended'));
    });
    await expect.poll(async () => page.locator('#playerVideo source').getAttribute('src'))
        .not.toBe(firstSource);
    expect(await page.evaluate(() => document.querySelectorAll('#playerVideo').length)).toBe(1);
});

test('endless handoff retains standard fullscreen without requesting it again', async ({ page }) => {
    await installFullscreenHarness(page);
    await page.request.post('/__test__/preferences', {
        data: { start_fullscreen: 'true' },
    });
    await seed(page, { id: 'full-old', status: 'finished', file: true, name: 'old.mp4' });
    await seed(page, { id: 'full-new', status: 'finished', file: true, name: 'new.mp4' });
    await page.reload();
    await installMediaHarness(page);
    await startEndlessFromCard(page, 'full-new');

    await page.locator('#playerVideo').evaluate(video => video.dispatchEvent(new Event('ended')));
    await expect(page.locator('#playerVideo source')).toHaveAttribute('src', '/api/file/full-old');
    expect(await page.evaluate(() => document.fullscreenElement?.id)).toBe('playerContainer');
    expect(await page.evaluate(() => window.__fullscreenRequests)).toBe(1);
});

test('autoplay denial offers one-action continuation', async ({ page }) => {
    await installMediaHarness(page, { denyFirstPlay: true });
    await seed(page, {
        id: 'denied-play', status: 'finished', file: true, name: 'denied.mp4',
    });
    await refresh(page);

    const card = page.locator('[data-row-id="denied-play"]');
    await card.locator('.kebab-btn').click();
    await card.getByRole('button', { name: 'Play All' }).click();
    const continueButton = page.getByRole('button', { name: 'Continue playback' });
    await expect(continueButton).toBeVisible();
    await continueButton.click();
    await expect.poll(() => page.evaluate(() => endlessPlayback.phase)).toBe('playing');
    expect(await page.evaluate(() => window.__playerPlayAttempts)).toBe(2);
});

test('each handoff fits its own intrinsic image within the available media stage', async ({ page }) => {
    await holdNativeMedia(page);
    await page.evaluate(() => {
        HTMLMediaElement.prototype.pause = function pause() {};
        HTMLMediaElement.prototype.load = function load() {
            queueMicrotask(() => this.dispatchEvent(new Event('loadedmetadata')));
        };
        HTMLMediaElement.prototype.play = function play() {
            queueMicrotask(() => this.dispatchEvent(new Event('playing')));
            return Promise.resolve();
        };
        const currentId = video => {
            const source = video.querySelector('source');
            return source ? source.getAttribute('src').split('/').pop() : '';
        };
        Object.defineProperty(HTMLVideoElement.prototype, 'videoWidth', {
            configurable: true,
            get() { return currentId(this) === 'size-first' ? 320 : 640; },
        });
        Object.defineProperty(HTMLVideoElement.prototype, 'videoHeight', {
            configurable: true,
            get() { return currentId(this) === 'size-first' ? 180 : 360; },
        });
    });
    await seed(page, { id: 'size-second', status: 'finished', file: true, name: 'second.mp4' });
    await seed(page, { id: 'size-first', status: 'finished', file: true, name: 'first.mp4' });
    await refresh(page);
    await startEndlessFromCard(page, 'size-first');
    const expectFitted = async (width, height) => {
        await expect.poll(() => page.locator('#playerVideo').evaluate(video => [video.videoWidth, video.videoHeight])).toEqual([width, height]);
        await expect(page.locator('#playerVideo')).toHaveCSS('object-fit', 'contain');
        const media = await page.locator('#playerMediaStage').boundingBox();
        const video = await page.locator('#playerVideo').boundingBox();
        expect(video.x).toBeCloseTo(media.x);
        expect(video.y).toBeCloseTo(media.y);
        expect(video.width).toBeCloseTo(media.width);
        expect(video.height).toBeCloseTo(media.height);
    };
    await expectFitted(320, 180);

    await page.locator('#playerVideo').evaluate(video => video.dispatchEvent(new Event('ended')));
    await expect(page.locator('#playerVideo source')).toHaveAttribute('src', '/api/file/size-second');
    await expectFitted(640, 360);
});

test('three-dot menu downloads the stored video to the browser', async ({ page }) => {
    await seed(page, {
        id: 'download-file', status: 'finished', file: true, name: 'saved video.mp4',
    });
    await refresh(page);

    const row = page.locator('[data-row-id="download-file"]');
    await row.locator('.kebab-btn').click();
    const downloadPromise = page.waitForEvent('download');
    await row.getByRole('button', { name: 'Download', exact: true }).click();
    const download = await downloadPromise;

    expect(download.suggestedFilename()).toBe('saved video.mp4');
    expect(await download.failure()).toBeNull();
});

test('Shuffle Clips remembers explicit invocation even on failure and remains account scoped', async ({ page }) => {
    await seed(page, { id: 'clip-choice', status: 'finished', file: true });
    await refresh(page);
    const requests = [];
    await page.route('**/api/playback-sessions', async route => {
        if (route.request().method() !== 'POST') return route.continue();
        requests.push(route.request().postDataJSON());
        return route.fulfill({
            status: 400, contentType: 'application/json',
            body: JSON.stringify({ error: 'No video can supply a valid clip.', code: 'no_shuffle_candidates' }),
        });
    });
    await choosePlaybackMode(page, 'Shuffle Clips');
    await expectMainPlaybackMode(page, 'Shuffle Clips', 'shuffle');
    await expect(page.locator('#endlessPlaybackButton')).toHaveAttribute(
        'title', 'Shuffle random 5–20 second clips from your library.',
    );
    expect(requests).toEqual([{ mode: 'shuffle_clips' }]);
    await page.reload();
    await expectMainPlaybackMode(page, 'Shuffle Clips', 'shuffle');
    await page.locator('#endlessPlaybackButton').click();
    await expect.poll(() => requests.length).toBe(2);
    expect(requests[1]).toEqual({ mode: 'shuffle_clips' });
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 420, height: 720 });
    await expect(page.locator('#endlessPlaybackButton span')).toBeHidden();
    await expect(page.locator('#endlessPlaybackButton')).toHaveAttribute('aria-label', 'Shuffle Clips');

    const username = `clip-account-${Date.now()}`;
    const password = 'browser-clips-password';
    const created = await page.request.post('/api/users', { data: { username, password, role: 'normal' } });
    expect(created.status()).toBe(201);
    await switchAccount(page, username, password);
    await expectMainPlaybackMode(page, 'Play All', 'play');
    await switchAccount(page, 'admin', 'browser-test-password');
    await expectMainPlaybackMode(page, 'Shuffle Clips', 'shuffle');
    await page.request.delete(`/api/users/${(await created.json()).id}`);
});

test('Shuffle Clips stays available outside the visible filter and survives blocked storage in-page', async ({ page }) => {
    await seed(page, { id: 'clip-available', status: 'finished', file: true });
    await refresh(page);
    await page.evaluate(() => {
        Storage.prototype.setItem = () => { throw new Error('Storage blocked'); };
    });
    await page.locator('#historySearchToggle').click();
    await page.locator('#historySearchInput').fill('no matching videos');
    await page.locator('#historySearchInput').press('Enter');
    await expect(page.locator('#historyList [data-row-id]')).toHaveCount(0);
    await expect(page.locator('#endlessPlaybackButton')).toBeDisabled();
    await page.getByRole('button', { name: 'Choose playback mode' }).click();
    await expect(page.locator('#playbackMenuShuffleClips')).toBeEnabled();
    await page.locator('#playbackMenuShuffleClips').click();
    await expectMainPlaybackMode(page, 'Shuffle Clips', 'shuffle');
    await expect(page.locator('#endlessPlaybackButton')).toBeEnabled();
    expect(await page.evaluate(() => rememberedPlaybackMode)).toBe('shuffle_clips');
});
