const { test, expect } = require('@playwright/test');
const { reset, seed, refresh } = require('./support.cjs');

test.beforeEach(async ({ page }) => reset(page));

async function addVideo(page, id = 'buffer-actions', fixture = 'edges') {
    await seed(page, {
        id, name: `${id}.webm`, status: 'finished', file: true,
        media_fixture: fixture, duration_seconds: fixture === 'edges' ? 30 : 60, media_metadata_probed: true,
    });
    await refresh(page);
}

async function openVideo(page, id = 'buffer-actions') {
    await page.locator(`[data-row-id="${id}"]`).getByRole('button', { name: 'Play', exact: true }).click();
}

async function playing(page) {
    await expect.poll(() => page.locator('#playerVideo').evaluate(video => ({
        paused: video.paused, readyState: video.readyState, error: video.error?.message,
        progressing: video.currentTime > 0,
    }))).toMatchObject({ paused: false, progressing: true });
}

async function expectCenteredBuffering(page) {
    const spinner = page.locator('#playerBufferingSpinner');
    await expect(spinner).toBeVisible();
    await expect(page.locator('#playerStatus')).toHaveText('Buffering');
    const video = await page.locator('#playerVideo').boundingBox();
    const feedback = await page.locator('#playerTransition').boundingBox();
    const text = await page.locator('#playerStatus').boundingBox();
    // The animated border rotates its own bounding box; measure its layout box.
    const wheel = await spinner.evaluate(node => ({ top: node.offsetTop, height: node.offsetHeight }));
    expect(Math.abs(feedback.x + feedback.width / 2 - video.x - video.width / 2)).toBeLessThan(2);
    expect(Math.abs(feedback.y + feedback.height / 2 - video.y - video.height / 2)).toBeLessThan(2);
    expect(feedback.y + wheel.top + wheel.height).toBeLessThanOrEqual(text.y + 1);
    const controls = await page.locator('#playerControls').boundingBox();
    expect(feedback.y + feedback.height).toBeLessThan(controls.y);
}

for (const { playlist, fullscreen, theme, motion } of [
    { playlist: false, fullscreen: false, theme: 'light', motion: 'no-preference' },
    { playlist: false, fullscreen: true, theme: 'dark', motion: 'reduce' },
    { playlist: true, fullscreen: false, theme: 'dark', motion: 'no-preference' },
    { playlist: true, fullscreen: true, theme: 'light', motion: 'reduce' },
]) {
    test(`delayed initial buffering is centered in ${playlist ? 'playlist' : 'direct'} ${fullscreen ? 'fullscreen' : 'overlay'} (${theme}, ${motion})`, async ({ page }) => {
        await page.emulateMedia({ reducedMotion: motion });
        await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
        await addVideo(page);
        let playlistId;
        if (playlist) {
            const response = await page.request.post('/api/playlists', {
                data: { name: 'Buffer queue', download_ids: ['buffer-actions'] },
            });
            playlistId = (await response.json()).id;
            await refresh(page);
        }
        let release;
        const held = new Promise(resolve => { release = resolve; });
        await page.route('**/api/file/buffer-actions', async route => {
            await held;
            await route.continue();
        });
        try {
            if (playlist) await page.evaluate(id => startPlaylistPlayback(id), playlistId);
            else await openVideo(page);
            if (fullscreen) {
                await page.locator('#playerFullscreen').click();
                await expect.poll(() => page.evaluate(() => document.fullscreenElement?.id)).toBe('playerContainer');
            }
            await expectCenteredBuffering(page);
            if (fullscreen) {
                const bounds = await page.locator('#playerContainer').boundingBox();
                await page.mouse.move(bounds.x + 20, bounds.y + bounds.height - 1);
                await expect(page.locator('#playerContainer')).toHaveClass(/player-controls-visible/);
            }
            await expect(page.locator('#playerBufferingSpinner')).toHaveCSS('animation-name', motion === 'reduce' ? 'none' : 'options-spin');
            if (playlist) await expect(page.locator('#playlistQueue')).toBeVisible();
            const videoBounds = await page.locator('#playerVideo').boundingBox();
            await page.evaluate(() => {
                window.__statusChanges = 0;
                new MutationObserver(records => { window.__statusChanges += records.length; })
                    .observe(document.getElementById('playerStatus'), { childList: true, characterData: true, subtree: true });
                const video = document.getElementById('playerVideo');
                for (let index = 0; index < 3; index++) video.dispatchEvent(new Event('waiting'));
            });
            expect(await page.evaluate(() => window.__statusChanges)).toBe(0);
            expect(await page.locator('#playerVideo').boundingBox()).toEqual(videoBounds);
        } finally {
            release();
        }
        await playing(page);
        await expect(page.locator('#playerTransition')).toBeHidden();
        await page.locator('#playerPlayPause').click();
        await expect(page.locator('#playerTransition')).toBeHidden();
        await page.locator('#playerVideo').evaluate(video => {
            video.dispatchEvent(new Event('waiting'));
            video.dispatchEvent(new Event('stalled'));
        });
        await expect(page.locator('#playerBufferingSpinner')).toBeHidden();
    });
}

for (const { fullscreen, playlist } of [
    { fullscreen: false, playlist: false },
    { fullscreen: true, playlist: false },
    { fullscreen: true, playlist: true },
]) {
    test(`unbuffered real-media seek waits, recovers and clears on close (${playlist ? 'playlist' : 'direct'} ${fullscreen ? 'fullscreen' : 'overlay'})`, async ({ page }) => {
        test.setTimeout(20_000);
        await addVideo(page, 'buffer-actions', 'fit-16-9');
        await addVideo(page, 'replacement');
        const supported = await page.evaluate(() => typeof MediaSource !== 'undefined'
            && MediaSource.isTypeSupported('video/webm; codecs="vp8"'));
        test.skip(!supported, 'This engine cannot incrementally decode the WebM fixture.');
        const media = await (await page.request.get('/api/file/buffer-actions')).body();
        if (playlist) {
            const response = await page.request.post('/api/playlists', {
                data: { name: 'Buffer queue', download_ids: ['buffer-actions'] },
            });
            await page.evaluate(id => startPlaylistPlayback(id), (await response.json()).id);
        } else await openVideo(page);
        await playing(page);
        await page.locator('#playerVideo').evaluate(async (video, bytes) => {
            const media = new Uint8Array(bytes);
            const source = new MediaSource();
            const opened = new Promise(resolve => source.addEventListener('sourceopen', resolve, { once: true }));
            video.src = URL.createObjectURL(source);
            video.load();
            await opened;
            const buffer = source.addSourceBuffer('video/webm; codecs="vp8"');
            const append = bytes => new Promise(resolve => {
                buffer.addEventListener('updateend', resolve, { once: true });
                buffer.appendBuffer(bytes);
            });
            // Delay the later real frames independently of demuxer HTTP read
            // ahead, which otherwise downloads this small fixture in full.
            await append(media.slice(0, 64000));
            source.duration = 60;
            window.__releaseMediaFrames = async () => {
                await append(media.slice(64000));
                source.endOfStream();
            };
            video.play().catch(() => {});
        }, [...media]);
        await playing(page);
        if (fullscreen) {
            await page.locator('#playerFullscreen').click();
            await expect.poll(() => page.evaluate(() => document.fullscreenElement?.id)).toBe('playerContainer');
        }
        await expect(page.locator('#playerBufferingSpinner')).toBeHidden();
        await page.locator('#playerVideo').evaluate(video => {
            window.__nativeWaiting = 0;
            video.addEventListener('waiting', () => { window.__nativeWaiting += 1; });
            video.currentTime = 50;
        });
        await expect.poll(() => page.evaluate(() => window.__nativeWaiting)).toBeGreaterThan(0);
        await expectCenteredBuffering(page);
        await page.evaluate(() => window.__releaseMediaFrames());
        await expect(page.locator('#playerBufferingSpinner')).toBeHidden();
        await expect.poll(() => page.locator('#playerVideo').evaluate(video => video.currentTime)).toBeGreaterThan(50);
        const objectUrl = await page.locator('#playerVideo').getAttribute('src');
        await page.locator('.player-close').click();
        await page.evaluate(url => URL.revokeObjectURL(url), objectUrl);
        await expect(page.locator('#playerBufferingSpinner')).toBeHidden();
        await openVideo(page, 'replacement');
        await playing(page);
        await expect(page.locator('#playerTransition')).toBeHidden();
    });
}

test('closing during initial buffering clears feedback before a different video opens', async ({ page }) => {
    await addVideo(page);
    await addVideo(page, 'replacement');
    let release;
    const held = new Promise(resolve => { release = resolve; });
    await page.route('**/api/file/buffer-actions', async route => {
        await held;
        await route.continue();
    });
    try {
        await openVideo(page);
        await expectCenteredBuffering(page);
        await page.locator('.player-close').click();
        await expect(page.locator('#playerBufferingSpinner')).toBeHidden();
        await openVideo(page, 'replacement');
        release();
        await playing(page);
        await expect(page.locator('#playerTransition')).toBeHidden();
        await expect(page.locator('#playerVideo source')).toHaveAttribute('src', '/api/file/replacement');
    } finally {
        release();
    }
});

test('media errors replace buffering with distinct usable recovery actions', async ({ page }) => {
    await seed(page, { id: 'buffer-actions', name: 'broken.webm', status: 'finished', file: true });
    await refresh(page);
    await openVideo(page);
    await expect(page.locator('#playerStatus')).toContainText('missing or uses an unsupported format');
    await page.locator('#playerFullscreen').click();
    await expect.poll(() => page.evaluate(() => document.fullscreenElement?.id)).toBe('playerContainer');
    const bounds = await page.locator('#playerContainer').boundingBox();
    await page.mouse.move(20, bounds.y + bounds.height - 1);
    await expect(page.locator('#playerContainer')).toHaveClass(/player-controls-visible/);
    await expect(page.locator('#playerBufferingSpinner')).toBeHidden();
    await expect(page.locator('#playerTransitionClose')).toBeVisible();
    await page.locator('#playerTransitionClose').click();
    await expect(page.locator('#playerBackdrop')).not.toHaveClass(/open/);
});

test('volume is hidden until speaker hover and stays usable while crossing onto the slider', async ({ page }) => {
    await page.evaluate(() => document.documentElement.dataset.theme = 'dark');
    await addVideo(page);
    await openVideo(page);
    await playing(page);
    const slider = page.locator('#playerVolume');
    await expect(slider).toBeHidden();
    await page.locator('#playerMute').hover();
    await expect(slider).toBeVisible();
    await slider.hover();
    await expect(slider).toBeVisible();
    await page.locator('#playerVideo').hover();
    await expect(slider).toBeHidden();
    await page.locator('#playerForward').focus();
    await page.keyboard.press('Tab');
    await expect(page.locator('#playerMute')).toBeFocused();
    await expect(slider).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(slider).toBeFocused();
    await page.keyboard.press('Home');
    await expect.poll(() => page.locator('#playerVideo').evaluate(video => video.volume)).toBe(0);
    await page.keyboard.press('Tab');
    await expect(slider).toBeHidden();
    await page.locator('#playerMute').hover();
    await expect(slider).toHaveCSS('width', '92px');
    const bounds = await slider.boundingBox();
    await page.mouse.move(bounds.x + 8, bounds.y + bounds.height / 2);
    await page.mouse.down();
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    await expect.poll(() => page.locator('#playerVideo').evaluate(video => video.volume)).toBeGreaterThan(0.3);
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y - 80);
    await expect(slider).toBeVisible();
    await page.mouse.up();
    await expect(slider).toBeHidden();
    expect(await page.locator('#playerVideo').evaluate(video => video.paused)).toBe(false);
});

for (const { fullscreen, motion, theme, width } of [
    { fullscreen: false, motion: 'no-preference', theme: 'light', width: 1280 },
    { fullscreen: true, motion: 'no-preference', theme: 'dark', width: 1280 },
    { fullscreen: false, motion: 'reduce', theme: 'dark', width: 360 },
    { fullscreen: true, motion: 'reduce', theme: 'light', width: 360 },
]) {
    test(`volume expands inline without shifting controls (${fullscreen ? 'fullscreen' : 'overlay'}, ${motion}, ${theme}, ${width})`, async ({ page }) => {
        await page.setViewportSize({ width, height: 740 });
        await page.emulateMedia({ reducedMotion: motion });
        await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
        await addVideo(page);
        await openVideo(page);
        await playing(page);
        if (fullscreen) {
            await page.locator('#playerFullscreen').click();
            await expect.poll(() => page.evaluate(() => document.fullscreenElement?.id)).toBe('playerContainer');
        }
        await page.locator('#playerContainer').focus();
        await page.locator('#playerVideo').hover();
        const speaker = page.locator('#playerMute');
        const volume = page.locator('#playerVolume');
        const controls = page.locator('#playerControls');
        await expect(volume).toBeHidden();
        expect(await volume.evaluate(node => getComputedStyle(node).pointerEvents)).toBe('none');
        const before = await controls.boundingBox();
        const videoBefore = await page.locator('#playerVideo').boundingBox();
        const actionBounds = await page.locator('#playerSpeed, #playerRepeat, #playerFullscreen').evaluateAll(nodes =>
            nodes.map(node => node.getBoundingClientRect().toJSON()));
        await volume.evaluate(node => {
            window.__volumeReveal = null;
            node.addEventListener('transitionrun', function sample(event) {
                if (event.propertyName !== 'width') return;
                node.removeEventListener('transitionrun', sample);
                const animations = node.getAnimations().map(animation => ({ animation, time: animation.currentTime }));
                for (const { animation } of animations) {
                    animation.pause();
                    animation.currentTime = animation.effect.getTiming().duration / 2;
                }
                window.__volumeReveal = { width: node.getBoundingClientRect().width,
                    opacity: Number(getComputedStyle(node).opacity) };
                for (const { animation, time } of animations) {
                    animation.currentTime = time;
                    animation.play();
                }
            });
        });
        await speaker.hover();
        await expect(volume).toBeVisible();
        // Native fullscreen may use the screen viewport instead of the requested viewport.
        const compact = await page.evaluate(() => matchMedia('(max-width: 640px)').matches);
        const finalWidth = compact ? 76 : 92;
        await expect(volume).toHaveCSS('width', `${finalWidth}px`);
        const button = await speaker.boundingBox();
        const slider = await volume.boundingBox();
        const timeline = await page.locator('#playerSeek').boundingBox();
        expect(slider.x).toBeGreaterThanOrEqual(button.x + button.width);
        expect(slider.y).toBeGreaterThanOrEqual(timeline.y + timeline.height);
        expect(Math.abs(slider.y + slider.height / 2 - button.y - button.height / 2)).toBeLessThan(1);
        expect(await controls.boundingBox()).toEqual(before);
        expect(await page.locator('#playerVideo').boundingBox()).toEqual(videoBefore);
        expect(await page.locator('#playerSpeed, #playerRepeat, #playerFullscreen').evaluateAll(nodes =>
            nodes.map(node => node.getBoundingClientRect().toJSON()))).toEqual(actionBounds);
        expect(await page.locator('#playerPlayPause svg').evaluate(node => node.getBoundingClientRect().width)).toBe(18);
        if (width === 1280) expect(before.height).toBeLessThanOrEqual(72);
        const sample = await page.evaluate(() => window.__volumeReveal);
        if (motion === 'reduce') {
            expect(sample).toBeNull();
            await expect(volume).toHaveCSS('transition-duration', '0s');
        } else {
            expect(sample).not.toBeNull();
            expect(sample.width).toBeGreaterThan(0);
            expect(sample.width).toBeLessThan(finalWidth);
            expect(sample.opacity).toBeGreaterThan(0);
            expect(sample.opacity).toBeLessThan(1);
        }
        for (const control of await controls.locator('button:visible, input:visible, select:visible').all()) {
            const bounds = await control.boundingBox();
            expect(bounds.x).toBeGreaterThanOrEqual(before.x);
            expect(bounds.x + bounds.width).toBeLessThanOrEqual(before.x + before.width);
        }
        await page.screenshot({ path: test.info().outputPath('compact-controls.png') });
    });
}

for (const { mode, fullscreen, paused } of [
    { mode: 'direct', fullscreen: false, paused: true },
    { mode: 'direct', fullscreen: true, paused: false },
    { mode: 'playlist', fullscreen: true, paused: true },
    { mode: 'sequential', fullscreen: false, paused: false },
]) {
    test(`ten-second actions seek once and clamp in ${mode} ${fullscreen ? 'fullscreen' : 'overlay'} (${paused ? 'paused' : 'playing'})`, async ({ page }) => {
        await addVideo(page);
        if (mode === 'playlist') {
            const response = await page.request.post('/api/playlists', {
                data: { name: 'Seek queue', download_ids: ['buffer-actions'] },
            });
            await page.evaluate(id => startPlaylistPlayback(id), (await response.json()).id);
        } else if (mode === 'sequential') await page.locator('#endlessPlaybackButton').click();
        else await openVideo(page);
        await playing(page);
        if (fullscreen) {
            await page.locator('#playerFullscreen').click();
            await expect.poll(() => page.evaluate(() => document.fullscreenElement?.id)).toBe('playerContainer');
        }
        if (paused) await page.locator('#playerPlayPause').click();
        await page.locator('#playerVideo').evaluate(video => {
            video.currentTime = 25;
            window.__seekWrites = [];
            window.__buttonPlaybackEvents = [];
            for (const name of ['play', 'pause']) {
                video.addEventListener(name, () => window.__buttonPlaybackEvents.push(name));
            }
            const descriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
            Object.defineProperty(video, 'currentTime', {
                configurable: true,
                get: () => descriptor.get.call(video),
                set: value => { window.__seekWrites.push(value); descriptor.set.call(video, value); },
            });
        });
        const rewind = page.getByRole('button', { name: 'Rewind 10 seconds', exact: true });
        const forward = page.getByRole('button', { name: 'Forward 10 seconds', exact: true });
        await expect(rewind).toBeVisible();
        await expect(forward).toBeVisible();
        await rewind.click();
        await rewind.click();
        await rewind.click();
        const writes = await page.evaluate(() => window.__seekWrites);
        expect(writes).toHaveLength(3);
        expect(writes[0]).toBeCloseTo(15, paused ? 5 : 0);
        expect(writes[1]).toBeCloseTo(5, paused ? 5 : 0);
        expect(writes[2]).toBe(0);
        await forward.click();
        await forward.click();
        const allWrites = await page.evaluate(() => window.__seekWrites);
        expect(allWrites).toHaveLength(5);
        expect(allWrites[3]).toBeCloseTo(10, paused ? 5 : 0);
        expect(allWrites[4]).toBeCloseTo(20, paused ? 5 : 0);
        expect(await page.locator('#playerVideo').evaluate(video => video.paused)).toBe(paused);
        expect(await page.evaluate(() => window.__buttonPlaybackEvents)).toEqual([]);
        await expect(page.locator('#playerVideo source')).toHaveAttribute('src', '/api/file/buffer-actions');
        await expect(rewind).toHaveAttribute('title', 'Rewind 10 seconds');
        await expect(forward).toHaveAttribute('title', 'Forward 10 seconds');
        if (!paused) await page.locator('#playerPlayPause').click();
        await forward.click();
        await expect.poll(() => page.locator('#playerVideo').evaluate(video => video.currentTime)).toBeCloseTo(30, 0);
        await page.locator('#playerVideo').evaluate(video => {
            Object.defineProperty(video, 'seekable', { configurable: true, value: { length: 0 } });
            video.dispatchEvent(new Event('progress'));
        });
        await expect(rewind).toBeDisabled();
        await expect(forward).toBeDisabled();
    });
}

async function recordSeekWrites(video) {
    await video.evaluate(video => {
        window.__shortcutSeekWrites = [];
        const clock = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
        Object.defineProperty(video, 'currentTime', {
            configurable: true,
            get: () => clock.get.call(video),
            set: target => {
                window.__shortcutSeekWrites.push({ from: clock.get.call(video), target });
                clock.set.call(video, target);
            },
        });
    });
}

async function takeSeekWrites(page) {
    return page.evaluate(() => window.__shortcutSeekWrites.splice(0));
}

for (const fullscreen of [false, true]) {
    test(`arrow keys seek ten seconds during ${fullscreen ? 'fullscreen' : 'overlay'} playback`, async ({ page }) => {
        await addVideo(page);
        await openVideo(page);
        await playing(page);
        const container = page.locator('#playerContainer');
        const video = page.locator('#playerVideo');
        if (fullscreen) {
            await page.locator('#playerFullscreen').click();
            await expect.poll(() => page.evaluate(() => document.fullscreenElement?.id)).toBe('playerContainer');
        }
        await container.focus();
        await expect(container).toBeFocused();
        await video.evaluate(video => { video.currentTime = 15; });
        await recordSeekWrites(video);

        for (const [key, offset] of [['ArrowLeft', -10], ['ArrowRight', 10]]) {
            await page.keyboard.press(key);
            const writes = await takeSeekWrites(page);
            expect(writes).toHaveLength(1);
            const { from, target } = writes[0];
            expect(target - from).toBeCloseTo(offset, 1);
            await expect.poll(() => video.evaluate((video, target) =>
                !video.seeking && video.currentTime > target + 0.02 && video.currentTime < target + 1.5,
            target)).toBe(true);
            expect(await video.evaluate(video => video.paused)).toBe(false);
            await expect(video.locator('source')).toHaveAttribute('src', '/api/file/buffer-actions');
        }
    });
}

test('arrow keys share the seek button limits and availability', async ({ page }) => {
    await addVideo(page);
    await openVideo(page);
    await playing(page);
    await page.locator('#playerPlayPause').click();
    const container = page.locator('#playerContainer');
    const video = page.locator('#playerVideo');
    const duration = await video.evaluate(video => video.duration);
    await recordSeekWrites(video);

    const directions = [
        { key: 'ArrowLeft', button: page.locator('#playerRewind'), position: 3, limit: 0 },
        { key: 'ArrowRight', button: page.locator('#playerForward'), position: 27, limit: duration - 0.001 },
    ];
    for (const { key, button, position, limit } of directions) {
        await video.evaluate((video, position) => { video.currentTime = position; }, position);
        await takeSeekWrites(page);
        await button.click();
        const buttonWrites = await takeSeekWrites(page);
        expect(buttonWrites).toHaveLength(1);
        expect(buttonWrites[0].target).toBeCloseTo(limit, 3);

        await video.evaluate((video, position) => { video.currentTime = position; }, position);
        await takeSeekWrites(page);
        await container.focus();
        await page.keyboard.press(key);
        const keyWrites = await takeSeekWrites(page);
        expect(keyWrites).toHaveLength(1);
        expect(keyWrites[0].target).toBe(buttonWrites[0].target);
    }

    await video.evaluate(video => {
        Object.defineProperty(video, 'seekable', { configurable: true, value: { length: 0 } });
        video.dispatchEvent(new Event('progress'));
    });
    for (const { key, button } of directions) {
        await expect(button).toBeDisabled();
        await page.keyboard.press(key);
        expect(await takeSeekWrites(page)).toEqual([]);
    }
});

test('focused seek and volume sliders keep their arrow key steps', async ({ page }) => {
    await addVideo(page);
    await openVideo(page);
    await playing(page);
    await page.locator('#playerPlayPause').click();
    const video = page.locator('#playerVideo');
    await video.evaluate(video => { video.currentTime = 15; });
    await recordSeekWrites(video);

    const seek = page.locator('#playerSeek');
    await expect(seek).toHaveValue('15');
    await seek.focus();
    await expect(seek).toBeFocused();
    for (const [key, target] of [['ArrowLeft', 14.9], ['ArrowRight', 15]]) {
        await page.keyboard.press(key);
        await expect(seek).toHaveValue(String(target));
        expect((await takeSeekWrites(page)).map(write => write.target)).toEqual([target]);
    }

    await page.locator('#playerMute').focus();
    await page.keyboard.press('Tab');
    const volume = page.locator('#playerVolume');
    await expect(volume).toBeFocused();
    for (const [key, value] of [['ArrowLeft', '99'], ['ArrowRight', '100']]) {
        await page.keyboard.press(key);
        await expect(volume).toHaveValue(value);
        expect(await takeSeekWrites(page)).toEqual([]);
    }
});

test('ten-second buttons preserve explicit seeks into configured intro and outro boundaries', async ({ page }) => {
    await page.request.post('/api/preferences', { data: { skip_video_edges: true } });
    await page.evaluate(() => loadPreferences());
    await addVideo(page);
    await openVideo(page);
    await playing(page);
    await page.locator('#playerPlayPause').click();
    await page.getByRole('button', { name: 'Rewind 10 seconds', exact: true }).click();
    await expect.poll(() => page.locator('#playerVideo').evaluate(video => video.currentTime)).toBeLessThan(1);
    await page.getByRole('button', { name: 'Forward 10 seconds', exact: true }).click();
    await page.getByRole('button', { name: 'Forward 10 seconds', exact: true }).click();
    await expect.poll(() => page.locator('#playerVideo').evaluate(video => video.currentTime)).toBeGreaterThanOrEqual(20);
    expect(await page.locator('#playerVideo').evaluate(video => video.paused)).toBe(true);
    await page.locator('#playerPlayPause').click();
    await expect.poll(() => page.locator('#playerVideo').evaluate(video => video.currentTime)).toBeGreaterThan(20);
});

test('touch can reveal volume and mute while narrow controls stay inside the player', async ({ browser, baseURL }) => {
    const context = await browser.newContext({ baseURL, hasTouch: true, viewport: { width: 360, height: 740 } });
    const page = await context.newPage();
    try {
        await reset(page);
        await addVideo(page);
        await openVideo(page);
        await playing(page);
        const volume = page.locator('#playerVolume');
        await expect(volume).toBeHidden();
        await page.locator('#playerMute').tap();
        await expect(volume).toBeVisible();
        await expect(volume).toHaveCSS('width', '76px');
        expect(await page.locator('#playerVideo').evaluate(video => video.muted)).toBe(true);
        const bounds = await volume.boundingBox();
        await page.touchscreen.tap(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
        await expect.poll(() => page.locator('#playerVideo').evaluate(video => video.volume)).toBeCloseTo(0.5, 1);
        const player = await page.locator('#playerContainer').boundingBox();
        for (const control of await page.locator('#playerControls button:visible, #playerControls input:visible, #playerSpeed').all()) {
            const bounds = await control.boundingBox();
            expect(bounds.x).toBeGreaterThanOrEqual(player.x);
            expect(bounds.x + bounds.width).toBeLessThanOrEqual(player.x + player.width + 1);
            // Firefox's bounding-box conversion can lose a few millionths of a CSS pixel.
            expect(Number(bounds.width.toFixed(5))).toBeGreaterThanOrEqual(44);
            expect(Number(bounds.height.toFixed(5))).toBeGreaterThanOrEqual(44);
        }
        await page.locator('#playerPlayPause').tap();
        await expect(volume).toBeHidden();
        await page.locator('#playerMute').tap();
        expect(await page.locator('#playerVideo').evaluate(video => video.muted)).toBe(false);
    } finally {
        await context.close();
    }
});
