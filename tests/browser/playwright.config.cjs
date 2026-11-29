const { defineConfig } = require('@playwright/test');

const browserName = process.env.VDL_TEST_BROWSER || 'chromium';

module.exports = defineConfig({
    testDir: '.',
    testMatch: '*.spec.cjs',
    fullyParallel: false,
    workers: 1,
    timeout: 10_000,
    expect: { timeout: 3_000 },
    use: {
        baseURL: process.env.VDL_BROWSER_BASE_URL,
        headless: true,
        browserName,
        permissions: browserName === 'chromium' ? ['clipboard-read', 'clipboard-write'] : [],
        trace: 'retain-on-failure',
        screenshot: 'only-on-failure',
    },
    outputDir: process.env.VDL_BROWSER_OUTPUT_DIR || 'test-results',
    reporter: [['list']],
});
