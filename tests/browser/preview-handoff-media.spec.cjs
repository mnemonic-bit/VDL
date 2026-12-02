const { test, expect } = require('@playwright/test');
const { execFileSync, spawnSync } = require('node:child_process');
const { reset, seed, refresh } = require('./support.cjs');

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const makeMontage = colors => execFileSync('ffmpeg', [
    '-v', 'error', '-filter_complex_threads', '1',
    ...colors.flatMap(color => ['-f', 'lavfi', '-i', `color=c=${color}:s=160x90:r=12:d=2`]),
    '-filter_complex', `${colors.map((_, index) => `[${index}:v]`).join('')}concat=n=${colors.length}:v=1:a=0[outv]`,
    '-map', '[outv]', '-an', '-c:v', 'libx264', '-threads', '1',
    '-pix_fmt', 'yuv420p', '-profile:v', 'baseline',
    '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1',
]);

test('an intentional hover records native readiness and completed preview delivery', async ({ page }) => {
    test.skip(!hasFfmpeg, 'Native MP4 hover diagnostics require ffmpeg.');
    const id = 'diagnostic-hover';
    await reset(page);
    await seed(page, {
        id, status: 'finished', thumbnail: 'decodable', montage: true,
        montage_base64: makeMontage(['lime', 'blue']).toString('base64'),
    });
    const saved = await page.request.post('/api/preferences', { data: { log_level: 'debug' } });
    expect(saved.ok()).toBe(true);
    await expect.poll(() => page.evaluate(() => mediaDiagnosticsEnabled)).toBe(true);
    await refresh(page);
    const preview = page.locator(`[data-row-id="${id}"] .history-preview`);
    const response = page.waitForResponse(item =>
        new URL(item.url()).pathname === `/api/preview/${id}` && item.status() === 206);
    await preview.hover();
    await expect(preview).toHaveClass(/preview-playing/);
    expect(new URL((await response).url()).searchParams.get('media_channel')).toBeTruthy();

    let rows;
    await expect.poll(async () => {
        const reply = await page.request.get('/api/system/logs?severity=debug');
        rows = (await reply.json()).items.filter(row => row.data.download_id === id
            && row.data.interaction_id);
        return rows.map(row => row.event_type).sort();
    }).toEqual(['hover_requested_preview', 'preview_fully_transmitted', 'preview_ready_to_play']);
    expect(new Set(rows.map(row => row.data.interaction_id)).size).toBe(1);
    expect(rows.filter(row => row.event_type !== 'hover_requested_preview')
        .every(row => Number.isInteger(row.data.elapsed_ms) && row.data.elapsed_ms >= 0)).toBe(true);
});

test('native MP4 pins the untrimmed preview until the next hover selects only its inner excerpt', async ({ page }) => {
    test.skip(!hasFfmpeg, 'Native MP4 handoff requires ffmpeg.');
    test.setTimeout(20_000);
    // Red and blue identify the removed endpoints; the retained inner excerpt is green.
    const montages = { legacy: makeMontage(['red', 'lime', 'blue']), current: makeMontage(['lime']) };
    await page.addInitScript(() => {
        window.__nativePreviewStreams = [];
        const BrowserEventSource = window.EventSource;
        window.EventSource = class extends BrowserEventSource {
            constructor(...args) { super(...args); window.__nativePreviewStreams.push(this); }
        };
    });
    await reset(page);
    let identity = 'legacy';
    const readiness = () => ({
        thumbnail: 'queued', montage: identity === 'legacy' ? 'queued' : 'ready',
        montage_delivery: { available: true, current: identity === 'current', identity,
            url: `/api/preview/native-hover?asset=${identity}` },
    });
    await page.route('**/api/assets/demand', route => {
        const demand = route.request().postDataJSON();
        return route.fulfill({ json: { assets: Object.fromEntries(demand.ids.map(id => [id, readiness()])) } });
    });
    await page.route('**/api/preview/native-hover/demand', route => route.fulfill({ json: { assets: { 'native-hover': readiness() } } }));
    await page.route('**/api/preview/native-hover?*', route => {
        const montage = montages[new URL(route.request().url()).searchParams.get('asset')];
        const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range || '');
        const headers = { 'Accept-Ranges': 'bytes', 'Content-Type': 'video/mp4', ETag: `"${new URL(route.request().url()).searchParams.get('asset')}"` };
        if (!range) return route.fulfill({ status: 200, headers, body: montage });
        const start = Number(range[1]);
        const end = Math.min(range[2] ? Number(range[2]) : montage.length - 1, montage.length - 1);
        headers['Content-Range'] = `bytes ${start}-${end}/${montage.length}`;
        return route.fulfill({ status: 206, headers, body: montage.subarray(start, end + 1) });
    });
    await seed(page, { id: 'native-hover', status: 'finished' });
    await refresh(page);
    const preview = page.locator('[data-row-id="native-hover"] .history-preview');
    await preview.hover();
    await expect(preview).toHaveClass(/preview-playing/);
    const video = preview.locator('video');
    await expect.poll(() => video.evaluate(video => video.currentTime)).toBeGreaterThan(0.1);
    await expect.poll(() => video.evaluate(video => video.duration)).toBe(6);
    const before = await video.evaluate(video => {
        window.__nativePinnedPreview = video;
        return video.currentTime;
    });
    identity = 'current';
    await page.evaluate(() => window.__nativePreviewStreams.at(-1).dispatchEvent(new MessageEvent('assets', { data: '{}' })));
    await page.waitForTimeout(400);
    await expect(video).toHaveAttribute('src', '/api/preview/native-hover?asset=legacy');
    expect(await video.evaluate(video => video === window.__nativePinnedPreview)).toBe(true);
    expect(await video.evaluate(video => video.currentTime)).toBeGreaterThan(before);
    expect(await video.evaluate(video => ({ paused: video.paused, muted: video.muted, error: video.error }))).toEqual({ paused: false, muted: true, error: null });
    const ranged = await page.evaluate(async () => {
        const response = await fetch('/api/preview/native-hover?asset=legacy', { headers: { Range: 'bytes=0-31' } });
        return { status: response.status, length: (await response.arrayBuffer()).byteLength, etag: response.headers.get('etag') };
    });
    expect(ranged).toEqual({ status: 206, length: 32, etag: '"legacy"' });
    await page.locator('.app-header').hover();
    await preview.hover();
    await expect(video).toHaveAttribute('src', '/api/preview/native-hover?asset=current');
    await expect(preview).toHaveClass(/preview-playing/);
    await expect.poll(() => video.evaluate(video => video.duration)).toBe(2);
    await expect.poll(() => video.evaluate(video => {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const context = canvas.getContext('2d');
        context.drawImage(video, 0, 0, 1, 1);
        const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
        return green > 200 && red < 30 && blue < 30;
    })).toBe(true);
    const library = await page.request.get('/api/library').then(response => response.json());
    expect(library.find(item => item.id === 'native-hover').view_count).toBe(0);
});

test('a published preview replays through the range endpoint while Delete is paused for another video', async ({ page }) => {
    test.skip(!hasFfmpeg, 'Native MP4 replay requires ffmpeg.');
    test.setTimeout(25_000);
    const retained = 'held-removal-replay';
    const target = 'preview-removal';
    const holdEndpoint = '/__test__/asset-hold/removal';
    const previewPath = `/api/preview/${retained}`;
    const previewWorkPath = `/__test__/preview-work/${retained}`;
    await reset(page);
    await page.goto('about:blank');
    await seed(page, {
        id: retained, status: 'finished', thumbnail: 'decodable', montage: true,
        montage_base64: makeMontage(['lime', 'lime']).toString('base64'),
    });
    await seed(page, { id: target, status: 'finished', thumbnail: 'decodable', montage: true });
    // Routing disables the browser cache while forwarding preview requests to Flask.
    await page.route(`**${previewPath}?*`, route => route.continue());
    await page.goto('/');
    const preview = page.locator(`[data-row-id="${retained}"] .history-preview`);
    const video = preview.locator('video');
    const waitForRange = identity => page.waitForResponse(response => {
        const url = new URL(response.url());
        return url.pathname === previewPath && response.status() === 206
            && (identity === undefined || url.searchParams.get('asset') === identity);
    }, { timeout: 3_000 });
    const [first] = await Promise.all([waitForRange(), preview.hover()]);
    const identity = new URL(first.url()).searchParams.get('asset');
    expect(identity).toMatch(/^[a-f0-9]{32}$/);
    await expect(preview).toHaveClass(/preview-playing/);
    await expect.poll(() => video.evaluate(element => element.currentTime)).toBeGreaterThan(0);
    await page.locator('.app-header').hover();
    await expect(video).not.toHaveAttribute('src', /.+/);
    expect(await (await page.request.get(previewWorkPath)).json()).toEqual({ jobs: [], queued: 0 });

    expect((await page.request.post(holdEndpoint, { data: { target } })).ok()).toBe(true);
    const removal = page.waitForResponse(`**/api/remove/${target}`);
    const holdIsActive = async () => (await (await page.request.get(holdEndpoint)).json()).active;
    try {
        const targetCard = page.locator(`[data-row-id="${target}"]`);
        await targetCard.locator('.kebab-btn').click();
        await targetCard.getByRole('button', { name: 'Delete', exact: true }).click();
        await expect.poll(holdIsActive).toBe(true);
        const range = await page.request.get(`${previewPath}?asset=${identity}`, {
            headers: { Range: 'bytes=0-31' }, timeout: 1_000,
        });
        expect(range.status()).toBe(206);
        expect(await range.body()).toHaveLength(32);
        const replayStart = Date.now();
        const [replay] = await Promise.all([waitForRange(identity), preview.hover()]);
        expect(replay.request().headers().range).toMatch(/^bytes=/);
        expect(replay.headers()['content-range']).toMatch(/^bytes /);
        await expect(preview).toHaveClass(/preview-playing/, { timeout: Math.max(1, 3_000 - (Date.now() - replayStart)) });
        expect(Date.now() - replayStart).toBeLessThan(3_000);
        expect(await holdIsActive()).toBe(true);
        expect(await (await page.request.get(previewWorkPath)).json()).toEqual({ jobs: [], queued: 0 });
        // Keep the removal paused for the full observation window.
        await new Promise(resolve => setTimeout(resolve, Math.max(0, 10_000 - (Date.now() - replayStart))));
        expect(await holdIsActive()).toBe(true);
    } finally {
        expect((await page.request.delete(holdEndpoint)).ok()).toBe(true);
        const accepted = await removal;
        if (accepted.status() === 202) {
            const { status_url: url } = await accepted.json();
            await expect.poll(async () => (await page.request.get(url)).status()).toBe(200);
        } else {
            expect(accepted.status()).toBe(200);
        }
    }
});

test('a cached hover plays and serves ranges while another preview is waiting for file synchronization', async ({ page }) => {
    test.skip(!hasFfmpeg, 'Native MP4 playback requires ffmpeg.');
    test.setTimeout(25_000);
    const retained = 'cached-before-publication';
    const target = 'held-publication';
    const holdEndpoint = '/__test__/asset-hold/publication';
    await reset(page);
    await page.goto('about:blank');
    await seed(page, {
        id: retained, status: 'finished', thumbnail: 'decodable', montage: true,
        montage_base64: makeMontage(['lime', 'lime']).toString('base64'),
    });
    await seed(page, { id: target, status: 'finished' });
    await page.goto('/');
    const preview = page.locator(`[data-row-id="${retained}"] .history-preview`);
    const holdIsActive = async () => (await (await page.request.get(holdEndpoint)).json()).active;
    expect((await page.request.post(holdEndpoint, { data: { target } })).ok()).toBe(true);
    try {
        expect((await page.request.post(`/api/preview/${target}/demand`)).ok()).toBe(true);
        await expect.poll(holdIsActive).toBe(true);
        const range = await page.request.get(`/api/preview/${retained}`, {
            headers: { Range: 'bytes=0-31' }, timeout: 1_000,
        });
        expect(range.status()).toBe(206);
        expect(await range.body()).toHaveLength(32);
        const start = Date.now();
        await preview.hover();
        await expect(preview).toHaveClass(/preview-playing/, { timeout: Math.max(1, 3_000 - (Date.now() - start)) });
        expect(Date.now() - start).toBeLessThan(3_000);
        expect(await holdIsActive()).toBe(true);
        await new Promise(resolve => setTimeout(resolve, Math.max(0, 10_000 - (Date.now() - start))));
        expect(await holdIsActive()).toBe(true);
    } finally {
        expect((await page.request.delete(holdEndpoint)).ok()).toBe(true);
    }
});
