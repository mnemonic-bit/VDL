const { test, expect } = require('@playwright/test');
const { execFileSync, spawnSync } = require('node:child_process');
const { readFile } = require('node:fs/promises');
const { reset } = require('./support.cjs');

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

async function uploadVideo(page, filename, codec, container) {
    const bytes = execFileSync('ffmpeg', [
        '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=12:duration=2',
        '-an', '-c:v', codec, '-threads', '1', '-pix_fmt', 'yuv420p',
        '-movflags', 'frag_keyframe+empty_moov', '-f', container, 'pipe:1',
    ]);
    await page.evaluate(({ filename, encoded, type }) => {
        const transfer = new DataTransfer();
        const data = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
        transfer.items.add(new File([data], filename, { type }));
        document.body.dispatchEvent(new DragEvent('dragenter', {
            bubbles: true, cancelable: true, dataTransfer: transfer,
        }));
        document.getElementById('uploadDropOverlay').dispatchEvent(new DragEvent('drop', {
            bubbles: true, cancelable: true, dataTransfer: transfer,
        }));
    }, { filename, encoded: bytes.toString('base64'), type: container === 'mov' ? 'video/quicktime' : 'video/mp4' });
    const card = page.locator('.history-card', { hasText: filename });
    await expect(card).toBeVisible();
    return { bytes, preview: card.locator('.history-preview'), id: await card.getAttribute('data-row-id') };
}

test.beforeEach(async ({ page }) => {
    test.skip(!hasFfmpeg, 'Native playback format checks require ffmpeg.');
    await reset(page);
});

test('a Library preview plays a decodable H.264 MOV', async ({ page }) => {
    const { preview } = await uploadVideo(page, 'type-hint.mov', 'libx264', 'mov');
    await preview.click();
    await expect.poll(() => page.locator('#playerVideo').evaluate(video => video.currentTime)).toBeGreaterThan(0.1);
});

test('an unsupported original can be downloaded after a Library preview fails', async ({ page, browserName }) => {
    test.skip(browserName === 'webkit', 'The MPEG-4 Part 2 fixture is known to fail in Chromium and Firefox.');
    const original = await uploadVideo(page, 'unsupported-codec.mp4', 'mpeg4', 'mp4');
    const mediaResponse = page.waitForResponse(response => new URL(response.url()).pathname === `/api/file/${original.id}`);
    await original.preview.click();
    expect((await mediaResponse).status()).toBe(206);
    const panel = page.locator('#playerTransition');
    await expect(panel.getByRole('status')).toContainText('browser may not support its format');
    const download = page.waitForEvent('download');
    await panel.getByRole('button', { name: 'Download', exact: true }).click();
    const attachment = await download;
    expect(attachment.suggestedFilename()).toBe('unsupported-codec.mp4');
    expect(await readFile(await attachment.path())).toEqual(original.bytes);

    await panel.getByRole('button', { name: 'Close', exact: true }).click();
    const control = await uploadVideo(page, 'control.mp4', 'libx264', 'mp4');
    await control.preview.click();
    await expect.poll(() => page.locator('#playerVideo').evaluate(video => video.currentTime)).toBeGreaterThan(0.1);
    await expect(panel).toBeHidden();
});
