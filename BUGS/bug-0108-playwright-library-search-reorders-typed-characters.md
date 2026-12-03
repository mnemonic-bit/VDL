## 108. Playwright Library Search reorders typed characters in GitHub Actions

**Severity:** Medium. The failing Playwright shard blocks the Validation
workflow's deterministic gate. User-facing impact is unconfirmed.

**Status:** Test fix implemented in VDL `1.2.5`. Hosted verification and
the cause of the original caret movement remain open. The local baseline
passed on VDL `1.2.4` (commit `b21a699`). The hosted revision and shard
number were unavailable in the supplied excerpt.

### Reported behavior

The Library variant of `Library submits one search after idle or Enter` in
`library-refresh-input.spec.cjs` expected `#historySearchInput` to contain
`Alpha` and observed `lphaA` for the duration of the 3,000 ms assertion.
The shard finished with one failure and 193 passes in 5.3 minutes and exited
with code 1. The test stopped at line 94 before checking for early search
work, idle submission, or Enter submission. [Text assertion](../tests/browser/library-refresh-input.spec.cjs#L113)
[Validation gate](../.github/workflows/validation.yml#L234)

The Actions log lists `test-failed-1.png`, `error-context.md`, and `trace.zip`
under `test-results/run-da5f2f125aba46729c9036f4c1960745/library-refresh-input-Libr-e19e5--search-after-idle-or-Enter/`.
The workflow uploads the results as
`playwright-failure-diagnostics-<shard>-attempt-<attempt>`. The artifact
contents were unavailable for this report. [Artifact upload](../.github/workflows/validation.yml#L171)

### Analysis

`prepareSearch` opens Library Search and checks focus. The click handler
focuses the input as its width, padding, and opacity begin transitioning.
The original test used `page.keyboard.insertText` for each character, with
a 100 ms Playwright clock advance between insertions. The focus check
establishes which element receives text. The caret position and transition
state at the first insertion in the hosted run are still unknown.
[Test setup](../tests/browser/library-refresh-input.spec.cjs#L54)
[Focus handler](../static/app.js#L2816)
[Input transition](../static/styles.css#L231)

One sequence that explains the exact output is a move to caret position
zero after inserting `A`. The remaining four characters would then be
inserted ahead of `A`. A controlled browser check produced that sequence.
The source of any such move in the hosted run remains unconfirmed.
The normal `createSearchSubmission` input handler reads the
already-edited value and restarts the 2,500 ms timer. It has no caret write.
[Input handler](../static/app.js#L2577)
[Idle interval](../static/app.js#L1877)

The original test installed the Playwright clock without pausing it. Bug 0056
documented how elapsed time between explicit clock advances can affect a
debounce assertion. That timing issue is relevant to the later assertions
in this test. The supplied error provides no evidence of an early request
or a causal link between clock drift and the reordered text.
[Bug 0056](bug-0056-debounce-browser-test-clock-kept-advancing.md)

### Local verification

Run the focused case with Chromium and point `VDL_PYTHON` to a Python 3.12
interpreter with the VDL dependencies installed.

```bash
VDL_PYTHON=python3.12 python3 tests/browser/run.py \
    library-refresh-input.spec.cjs \
    -g 'Library submits one search after idle or Enter' --repeat-each=30
```

- `passed` — The unchanged focused case passed all 30 repetitions on
  `b21a699` with Python 3.12.14, Node.js 22.23.5, and Playwright 1.63.0.
- `passed` — The unchanged focused case passed another 10 repetitions
  with Node.js 24.8.0, the version pinned in the Actions workflow.
  [Workflow setup](../.github/workflows/validation.yml#L140)
- `passed` — In a temporary Chromium check, moving the caret from offset
  1 to offset 0 immediately after typing `A` produced `lA`, `lpA`,
  `lphA`, and `lphaA` as the remaining characters arrived.
- `inconclusive` — A shortened, instrumented Chromium check returned
  `Alpha` in all five repetitions per condition with the original input
  transition and clock setup, with the transition disabled, and with the
  clock paused. The check did not establish which condition matters on
  the hosted runner.
- `inconclusive` — The local baseline did not reproduce the hosted failure.
  The failing run's trace is needed to compare the actions, browser state,
  and request timing with the local run.
- `failed` — A full local spec run with Node.js 22.23.5 passed both search
  submission cases and failed the refresh latency case. That case measured
  119.9 ms against a budget of less than 100 ms while another probe was running.
  [Latency case](../tests/browser/library-refresh-input.spec.cjs#L350)
- `passed` — An isolated full spec run with Node.js 24.8.0 passed all six
  cases, including the refresh latency case.

### Acceptance criteria

- **AC-1** On a failing run, record the input event data, field value,
  selection range, and focus around each insertion. Compare input during
  the expansion transition with input after it settles. If the order
  still changes, compare `insertText` with native key events under the
  same conditions. Use the first divergent event to locate the cause.
- **AC-2** Preserve per-character input coverage. Verify that typing
  `Alpha` leaves the field at `Alpha` with no search work while typing and
  no request before the idle deadline. Verify exactly one
  `/api/library?filter=Alpha` search after idle. Replace the draft with
  `Bravo`, press Enter, and verify exactly one query for `Bravo` with no
  duplicate after the former idle deadline.
- **AC-3** Verify the Library and History cases in
  `library-refresh-input.spec.cjs` and verify the corresponding GitHub
  Actions shard on the fix revision.

### Test fix

The Library and History submission cases now wait for the input transition
to finish, pause the Playwright clock, and send one key event per character.
The cases check for no search work through 2,499 ms, one `Alpha` search at
2,500 ms, and one `Bravo` search after Enter. If typing fails, Playwright
attaches the `beforeinput` and `input` event data, field value, selection
range, and focus. [Submission cases](../tests/browser/library-refresh-input.spec.cjs#L67)

An instrumented Chromium probe observed `Alpha` in all three repetitions
for each input path. It used `insertText` during expansion, `insertText`
after expansion, and key events after expansion. A controlled caret move
to offset zero after `A` produced `lphaA` in all three repetitions. The
probe reproduced the reported text under injection. The original hosted
trigger remains unconfirmed.

- `passed` — `python3 tests/browser/run.py library-refresh-input.spec.cjs`
  passed all six cases on Chromium with Node.js 24.8.0 and Python 3.12.14.
- `passed` — `python3 tests/run-area.py history live-refresh --layer browser`
  passed all 107 cases with the same browser and runtimes.
- `passed` — With the caret reset injected into a temporary copy of the
  updated Library test, the text assertion failed with `lphaA`. The
  `search-input-events` trace attachment recorded the caret at offset zero
  before `l` while focus remained on the input.
- `passed` — `./tests/run-all.sh --unit` completed with Python 3.12.14 and
  temporary files on tmpfs. The gate ran 1,072 tests with 10 skips and
  measured 92.4% `vdl.py` line coverage against the 90% minimum.
- `not_run` — GitHub Actions verification requires a run on a revision
  containing the fix. The original hosted trace was unavailable.
