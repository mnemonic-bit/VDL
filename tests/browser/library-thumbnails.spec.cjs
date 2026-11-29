const { test, expect } = require('@playwright/test');
const { reset, seed } = require('./support.cjs');

const card = (page, id) => page.locator(`#historyList [data-row-id="${id}"]`);

async function armHold(page, kind, target) {
    const endpoint = `/__test__/asset-hold/${kind}`;
    expect((await page.request.post(endpoint, { data: { target } })).ok()).toBe(true);
    return {
        active: async () => (await (await page.request.get(endpoint)).json()).active,
        release: async () => expect((await page.request.delete(endpoint)).ok()).toBe(true),
    };
}

async function expectDecodedThumbnail(row) {
    await row.scrollIntoViewIfNeeded();
    await expect.poll(() => row.locator('img').evaluate(image => image.naturalWidth)).toBe(1);
}

test.beforeEach(async ({ page }) => {
    await reset(page);
    await page.goto('about:blank');
    await page.request.post('/__test__/preferences', { data: { history_page_size: '5' } });
});
test.setTimeout(20_000);

test('a cached Library thumbnail loads while Delete is paused for another video', async ({ page }) => {
    for (let index = 1; index <= 7; index++) {
        await seed(page, {
            id: `delete-thumbnail-${index}`, status: 'finished',
            thumbnail: 'decodable', montage: true,
        });
    }
    await page.goto('/');
    const target = 'delete-thumbnail-7';
    const retained = 'delete-thumbnail-1';
    await expectDecodedThumbnail(card(page, target));
    const held = await armHold(page, 'removal', target);
    const removal = page.waitForResponse(`**/api/remove/${target}`);
    try {
        await card(page, target).locator('.kebab-btn').click();
        await card(page, target).getByRole('button', { name: 'Delete', exact: true }).click();
        await expect.poll(held.active).toBe(true);
        await page.getByRole('button', { name: 'Next page' }).click();
        await expectDecodedThumbnail(card(page, retained));
        const response = await page.request.get(`/api/thumbnail/${retained}`, { timeout: 3_000 });
        expect(response.status()).toBe(200);
        expect(await held.active()).toBe(true);
    } finally {
        await held.release();
        expect((await removal).status()).toBe(200);
    }
    expect((await page.request.get(`/api/thumbnail/${target}`)).status()).toBe(404);
});

test('paging to a cold Library thumbnail loads it while a background montage is paused', async ({ page }) => {
    const montage = 'held-thumbnail-montage';
    const cold = 'cold-page-thumbnail';
    // Reserve the oldest Library position before the source enters the queue.
    await seed(page, { id: cold, status: 'finished', file: false });
    await seed(page, { id: montage, status: 'finished', thumbnail: 'decodable' });
    const held = await armHold(page, 'montage', `${montage}.mp4`);
    try {
        expect((await page.request.get(`/api/thumbnail/${montage}`)).status()).toBe(200);
        await expect.poll(held.active).toBe(true);
        await seed(page, { id: cold, status: 'finished' });
        for (let index = 2; index <= 5; index++) {
            await seed(page, {
                id: `hot-thumbnail-${index}`, status: 'finished',
                thumbnail: 'decodable', montage: true,
            });
        }
        await page.goto('/');
        await expect(card(page, montage)).toBeVisible();
        await expect(card(page, cold)).toHaveCount(0);
        const [demand] = await Promise.all([
            page.waitForResponse(response =>
                new URL(response.url()).pathname === '/api/assets/demand'
                && response.request().postDataJSON().ids.includes(cold)),
            page.getByRole('button', { name: 'Next page' }).click(),
        ]);
        expect(demand.ok()).toBe(true);
        await expectDecodedThumbnail(card(page, cold));
        expect(await held.active()).toBe(true);
    } finally {
        await held.release();
    }
});
