const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const YAML = require('yaml');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const workflow = YAML.parse(read('.github/workflows/validation.yml'));
const workloadJobs = ['python-coverage', 'node-and-companion', 'playwright', 'real-media', 'container'];
const validationJobs = ['preflight', ...workloadJobs];
const gate = workflow.jobs['deterministic-gate'];

function assertStepsInOrder(jobId, ...patterns) {
    const steps = workflow.jobs[jobId].steps;
    let previous = -1;
    for (const pattern of patterns) {
        const index = steps.findIndex(step => pattern.test(step.run || step.uses || ''));
        assert.ok(index > previous, jobId + ' requires ' + pattern + ' in order');
        previous = index;
    }
}

test('validation runs independent workloads on the event revision after preflight', () => {
    assert.equal(workflow.name, 'Validation');
    assert.deepEqual(workflow.on, {
        pull_request: { branches: ['main'] },
        workflow_call: null,
    });
    assert.deepEqual(workflow.permissions, { contents: 'read' });
    assert.deepEqual(Object.keys(workflow.jobs).sort(), [...validationJobs, 'deterministic-gate'].sort());
    assert.equal(workflow.jobs.preflight.needs, undefined);
    for (const jobId of workloadJobs) {
        assert.deepEqual([workflow.jobs[jobId].needs].flat(), ['preflight']);
        assert.equal(workflow.jobs[jobId].if, undefined);
    }
    for (const jobId of validationJobs) {
        const job = workflow.jobs[jobId];
        assert.equal(job['runs-on'], 'ubuntu-24.04');
        assert.equal(job['continue-on-error'], undefined);
        const checkout = job.steps.find(step => step.uses?.startsWith('actions/checkout@'));
        assert.equal(checkout?.with?.ref, '${{ github.sha }}');
        assert.equal(checkout?.with?.['persist-credentials'], false);
        for (const step of job.steps) {
            assert.equal(step['continue-on-error'], undefined);
            if (step.uses) {
                assert.match(step.uses, /@[a-f0-9]{40}$/);
            }
        }
    }
});

test('preflight checks test-area ownership before installing tooling and verifies CodeQL pins', () => {
    assertStepsInOrder('preflight',
        /^actions\/setup-python@/,
        /^python tests\/run-area\.py --check$/,
        /^actions\/setup-node@/,
        /^npm ci$/,
        /^node scripts\/check-codeql-pins\.cjs$/);
});

test('coverage, media, and container jobs retain their test tier and prerequisites', () => {
    for (const [jobId, command] of [
        ['python-coverage', /^\.\/tests\/run-all\.sh --unit$/],
        ['real-media', /^\.\/tests\/run-all\.sh --media$/],
    ]) {
        const python = workflow.jobs[jobId].steps.find(step => step.uses?.startsWith('actions/setup-python@'));
        assert.equal(python?.with?.['python-version'], '3.12');
        assertStepsInOrder(jobId,
            /^actions\/setup-python@/,
            /python -m pip install -r requirements\.txt/,
            command);
    }
    assert.match(read('tests/coverage_gate.py'), /^MINIMUM_PERCENT = 90\.0$/m);
    assertStepsInOrder('real-media', /apt-get install[^\n]* ffmpeg/, /^\.\/tests\/run-all\.sh --media$/);
    assertStepsInOrder('container', /^\.\/tests\/container\/check-lock\.sh$/, /^\.\/tests\/run-all\.sh --container$/);
});

test('Node uses the configured Python and the companion package check gets the event base', () => {
    const jobId = 'node-and-companion';
    assertStepsInOrder(jobId,
        /^actions\/setup-python@/,
        /python -m pip install -r requirements\.txt/,
        /^node --test tests\/\*\.test\.cjs$/);
    assertStepsInOrder(jobId, /^actions\/setup-node@/, /^npm ci$/, /^node --test tests\/\*\.test\.cjs$/);
    const steps = workflow.jobs[jobId].steps;
    const node = steps.find(step => step.run === 'node --test tests/*.test.cjs');
    assert.equal(node.env?.VDL_PYTHON, 'python');
    const checkout = steps.find(step => step.uses?.startsWith('actions/checkout@'));
    assert.equal(checkout.with['fetch-depth'], 0);
    const companion = steps.find(step => step.run?.includes('scripts/extension_release.py validate'));
    assert.equal(companion?.env?.BASE_REF, '${{ github.event.pull_request.base.sha || github.event.before }}');
    assert.match(companion.run, /npm run extension:lint/);
    assert.match(companion.run, /npm run extension:build -- --artifacts-dir "\$RUNNER_TEMP\/extension-build"/);
    assert.match(companion.run, /validate --base-ref "\$BASE_REF"/);
    assert.match(companion.run, /--built-dir "\$RUNNER_TEMP\/extension-build"/);
});

test('Playwright runs four Chromium shards and uploads diagnostics for each failing shard', () => {
    const job = workflow.jobs.playwright;
    assert.deepEqual(job.strategy.matrix, { shard: [1, 2, 3, 4] });
    assert.equal(job.strategy['fail-fast'], false);
    assertStepsInOrder('playwright',
        /^actions\/setup-python@/,
        /python -m pip install -r requirements\.txt/,
        /npx playwright install --with-deps chromium/,
        /^python tests\/browser\/run\.py --shard=\$\{\{ matrix\.shard \}\}\/4$/);
    const install = job.steps.find(step => step.run?.includes('npx playwright install --with-deps chromium'));
    assert.equal(install['working-directory'], 'tests/browser');
    assert.match(install.run, /^npm ci$/m);
    const shard = job.steps.findIndex(step => step.run?.startsWith('python tests/browser/run.py --shard='));
    assert.equal(job.steps[shard].env?.VDL_PYTHON, 'python');
    const upload = job.steps.findIndex(step => step.with?.path === 'tests/browser/test-results/');
    assert.ok(upload > shard);
    const artifact = job.steps[upload];
    assert.match(artifact.uses, /^actions\/upload-artifact@[a-f0-9]{40}$/);
    assert.equal(artifact.if, 'failure() && steps.' + job.steps[shard].id + ".outcome == 'failure'");
    assert.equal(artifact.with.name,
        'playwright-failure-diagnostics-${{ matrix.shard }}-attempt-${{ github.run_attempt }}');
    assert.equal(artifact.with['if-no-files-found'], 'ignore');
});

test('Deterministic gate always checks every validation job and Playwright shard', () => {
    assert.equal(gate.name, 'Deterministic gate');
    assert.equal(gate.if, 'always()');
    assert.deepEqual([...gate.needs].sort(), [...validationJobs].sort());
    assert.equal(gate['continue-on-error'], undefined);
    const step = gate.steps.find(candidate => candidate.env?.VALIDATION_RESULTS === '${{ toJSON(needs) }}');
    assert.ok(step?.run);
    assert.equal(step.if, undefined);
    assert.equal(step['continue-on-error'], undefined);

    const shards = workflow.jobs.playwright.strategy.matrix.shard;
    const outputs = Object.fromEntries(shards.map(shard => ['shard-' + shard, 'success']));
    for (const shard of shards) {
        assert.equal(workflow.jobs.playwright.outputs['shard-' + shard],
            '${{ matrix.shard == ' + shard + " && job.status || '' }}");
    }
    const success = Object.fromEntries(validationJobs.map(jobId => [jobId, { result: 'success' }]));
    success.playwright.outputs = outputs;

    function runGate(results) {
        const result = spawnSync('bash', ['-e', '-c', step.run], {
            encoding: 'utf8',
            env: { ...process.env, VALIDATION_RESULTS: JSON.stringify(results) },
        });
        assert.ifError(result.error);
        assert.notEqual(result.status, null);
        return result;
    }

    const passing = runGate(success);
    assert.equal(passing.status, 0, passing.stdout + passing.stderr);
    for (const [jobId, result] of [
        ['preflight', 'failure'],
        ['python-coverage', 'skipped'],
        ['node-and-companion', 'cancelled'],
        ['playwright', 'failure'],
        ['real-media', 'timed_out'],
        ['container', undefined],
    ]) {
        const rejected = runGate({ ...success, [jobId]: { ...success[jobId], result } });
        assert.notEqual(rejected.status, 0);
        assert.match(rejected.stdout + rejected.stderr,
            new RegExp(jobId + ' did not pass \\(' + (result ?? 'missing') + '\\)'));
    }

    const incompleteOutputs = { ...outputs, 'shard-2': 'failure' };
    delete incompleteOutputs['shard-4'];
    const rejected = runGate({ ...success, playwright: { result: 'success', outputs: incompleteOutputs } });
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stdout + rejected.stderr, /Playwright shard 2 did not pass \(failure\)/);
    assert.match(rejected.stdout + rejected.stderr, /Playwright shard 4 did not pass \(missing\)/);
    const missingJob = { ...success };
    delete missingJob.container;
    const missing = runGate(missingJob);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stdout + missing.stderr, /container did not pass \(missing\)/);
    assert.notEqual(runGate({}).status, 0);
});

test('Main calls the reusable validation workflow', () => {
    const main = YAML.parse(read('.github/workflows/main.yml')).jobs;
    assert.equal(main.validation.uses, './.github/workflows/validation.yml');
});

test('the local full-suite command runs all four tiers sequentially', () => {
    assert.match(read('tests/run-all.sh'), /--all\)\s+run_unit\s+run_browser\s+run_media\s+run_container\s+;;/);
});
