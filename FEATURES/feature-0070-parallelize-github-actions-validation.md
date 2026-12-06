# Parallelize GitHub Actions validation

**Source:** User request to shorten full-suite CI feedback\
**Status:** Implemented in VDL `0.70.0` (commit `d2d24a6`)\
**Baseline:** Commit `af05886`, application version `0.69.10`\
**Related:** [Feature 0068, focused test selection](feature-0068-focused-test-selection-by-functional-area.md)

## Goal

Reduce the time contributors wait for GitHub Actions to report a required
validation result. Run the existing validation tiers concurrently and split
Playwright across four runners. Every existing check must contribute to the
required result. Keep the local full-suite command and the 90% `vdl.py` line
coverage minimum. [Validation workflow](../.github/workflows/validation.yml) ·
[Local tier runner](../tests/run-all.sh) · [Coverage gate](../tests/coverage_gate.py)

One successful GitHub Actions run spent 27m 25s inside the combined
`./tests/run-all.sh --all` step. That step executed Python coverage,
Playwright, real-media integration, and the container build and smoke checks
in sequence. Local Playwright discovery at the baseline found 851 cases in
57 files. Four file-level shards selected 241, 185, 223, and 202 cases, with
every baseline case selected exactly once. The shard counts describe
selection and give no elapsed time for individual shards.
[Baseline Actions run](https://github.com/mnemonic-bit/VDL/actions/runs/42895322720/job/130106808197)

## Validation jobs

Keep the `Validation` workflow's pull-request trigger for `main` and its
`workflow_call` entry point. Use separate `ubuntu-24.04` jobs on the same
event-selected revision. Run the test tiers and package checks independently
after the preflight checks pass.

| Job | Required work |
| --- | --- |
| Preflight | Run `python tests/run-area.py --check` after setting up Python and before installing test dependencies. Validate the pinned CodeQL actions before the test jobs start. |
| Python coverage | Run `./tests/run-all.sh --unit` with Python 3.12 and enforce the existing 90% minimum. |
| Node and Firefox companion | Run `node --test tests/*.test.cjs` with the configured Python and server dependencies available. Run the existing Firefox companion lint, build, and package validation. Retain the event-derived base revision and the Git history required for the extension version check. |
| Playwright | Run the four Chromium shards described below. |
| Real media | Run `./tests/run-all.sh --media` with the existing native media tools and required test dependencies. |
| Container | Validate the multi-platform dependency lock and run `./tests/run-all.sh --container`. Build and smoke-test the image from the checked-out revision. |

Retain the existing validation permissions and reviewed full-SHA action pins.
Use each job's dependency installation and checkout to provide its inputs.
Keep `./tests/run-all.sh --all` as the sequential local command. This feature
changes GitHub Actions scheduling. The Python fixture, asset generation,
coverage instrumentation, and browser assertions are outside its scope.

## Playwright shards

Create a matrix for shard indices 1 through 4. Run each job through
`python tests/browser/run.py --shard=N/4`, with `N` supplied by the matrix.
Keep the existing Chromium configuration and one worker per shard. Each job
gets a separate checkout, Flask fixture process, SQLite database, and media
directory. Use file-level sharding with the existing test discovery so new
browser specs enter the full gate automatically.
[Browser runner](../tests/browser/run.py) ·
[Playwright sharding](https://playwright.dev/docs/test-sharding)

Set the browser matrix's `fail-fast` to `false` so other shards can finish
if one fails. When a shard's Playwright step fails, upload its available
`tests/browser/test-results/` as a shard-specific artifact. Preserve the
existing failure traces and screenshots. Include the shard index in the
artifact name so multiple failing shards can upload independently.

## Required check and publication

Keep job ID `deterministic-gate` and display name `Deterministic gate` in
the `Validation` workflow. Make the job depend on every validation job in
the table, including the Playwright matrix. Evaluate dependencies with
`always()` and require an explicit `success` result for each dependency.
A failed, skipped, cancelled, or timed-out dependency must prevent the
required check from succeeding. Report any dependency that did not pass in
the job output. Keep `Validation / Deterministic gate` as the required
pull-request check.
[Repository settings](../.github/REPOSITORY_SETTINGS.md) ·
[GitHub required-check guidance](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks#handling-skipped-but-required-checks)

Keep `Main` calling the same reusable workflow. Firefox companion resolution
and image publication must stay gated on successful validation of the
publication commit. Retain the release workflow's separate amd64 and arm64
image smoke checks. [Main workflow](../.github/workflows/main.yml)

## Acceptance criteria

| ID | Required result | Verification |
| --- | --- | --- |
| AC-01 | The parallel workflow retains every check in the baseline workflow and the 90% coverage minimum. | Update `tests/validation-workflow.test.cjs` to verify job membership, prerequisite ordering, the interpreter used by Node tests, and shard diagnostics. Run the workflow regression tests and verify the Python coverage result on GitHub Actions. |
| AC-02 | The four shards collectively select every Chromium test exactly once. Each shard uses its own fixture and one worker. | Compare the union of the four Playwright `--list` results with an unsharded listing for the same checkout. Check for overlap and run the matrix on a pull request. |
| AC-03 | The existing required check succeeds only when every dependency succeeds. Failed browser shards retain separate diagnostics when artifacts are available. | Verify the exact check name on a pull request. Exercise the gate with successful and unsuccessful dependency results, including a skipped dependency and a failed matrix member. Verify the unsuccessful run blocks the required check and captures available browser diagnostics. |
| AC-04 | The reusable workflow still gates resolution and publication on `main`, and the local full-suite command retains all four tiers. | Verify the `Main` dependency graph and the local tier runner. Confirm the reusable workflow reports the aggregate result to its caller. |
| AC-05 | The split reduces GitHub Actions wall time for the same tests. | Compare successful serial and parallel runs with the same application and test code and runner label. Measure from workflow start to completion of the required check. Record both durations, each parallel job's duration, and which job finished last. Repeat the comparison if runner queue delays obscure the result. Use the 27m 25s combined-step observation as historical context. |
