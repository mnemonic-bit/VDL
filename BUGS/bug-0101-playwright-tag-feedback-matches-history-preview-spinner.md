## 101. Playwright tag-feedback tests match the History preview spinner

**Severity:** Medium — three tests fail the Playwright validation job and
stop it before the remaining assertions in those tests can run.

**Status:** Fixed locally in version `1.0.7`. Hosted verification is pending.
The failures reproduced on commit `a7d742d`, version `1.0.6`, on 2026-11-29.
The original GitHub Actions run URL, commit SHA, and browser engine were
unavailable. The supplied log identifies the diagnostic directory as
`test-results/run-a559340162f44ac8b0a7d3189e819896/`.

### Reported behavior

The older GitHub Actions run ended with 3 failed and 189 passed in 6.0
minutes, with exit code 1. The preceding `library-refresh-input.spec.cjs:324`
entry passed. All three failures came from
[`tests/browser/immediate-feedback.spec.cjs`](../tests/browser/immediate-feedback.spec.cjs).

| Test case | Expected | Observed |
| --- | --- | --- |
| [Immediate tag add and queue acknowledgement with server-sent events (SSE) blocked](../tests/browser/immediate-feedback.spec.cjs#L47) | One spinner for the sending `Music` chip | The row locator matched two elements for the full 3,000 ms timeout. |
| [Backspace with a pending predecessor and removal acknowledgement](../tests/browser/immediate-feedback.spec.cjs#L96) | One spinner while the `Pending` chip awaits removal acknowledgement | The row locator matched two elements for the full 3,000 ms timeout. |
| [Fixed tag status slot in Dark theme with reduced motion](../tests/browser/immediate-feedback.spec.cjs#L226) | The pending chip spinner has `aria-hidden="true"`. | Playwright reported a strict mode violation. One match was inside the Play button, and the other was the chip spinner. |

The supplied log lists a screenshot, `error-context.md`, and `trace.zip`
for each failure. The analysis used the pasted log and a local reproduction.

### Cause

[`renderHistoryCard`](../static/app.js#L5680) renders the hover-preview
waiting indicator inside the Play button. The indicator uses both
`.tag-status-slot` and `.tag-spinner`, which
[`tagChipHtml`](../static/app.js#L2710) also uses for pending tag chips.
The [preview CSS](../static/styles.css#L759) hides the indicator until the
preview is waiting. The element remains in the DOM, so the row-wide class
locators include it even when it is hidden. The preview indicator's wrapper
carries `aria-hidden="true"`, while the tag chip sets the attribute on the
spinner itself. The two elements in the strict mode error match that markup.

Commit `48488f3` introduced the selector collision in version `1.0.0` by
adding the shared classes to the Play button as part of browser-demand
preview generation.
([Feature 0074](../FEATURES/feature-0074-generate-preview-sequences-from-browser-demand.md))

The same collision compromises the later post-acknowledgement spinner count
and status-slot width checks. The first test also times feedback using
`document.querySelector('.tag-spinner')`, which can already match the preview
indicator before a tag is submitted. The failures establish a test selector
regression. The supplied log does not establish a tag mutation failure.

### Local reproduction

With `requirements.txt` installed in the selected Python environment and
Playwright Chromium installed, run from the repository root:

```bash
VDL_TEST_BROWSER=chromium python3 tests/browser/run.py immediate-feedback.spec.cjs \
    --grep 'tags render immediately|pending predecessor|pending chips keep' --workers=1
```

**Result: failed.** Chromium with a Python 3.12.14 fixture exited with code
1 on commit `a7d742d`. All three tests failed at the same assertions as the
hosted log. The local diagnostics directory is
`tests/browser/test-results/run-225be41bad7a4975bf3d68491acd07f7/`.

**Selector probe: passed.** In a temporary copy of the spec, prefix each
`.tag-spinner` and `.tag-status-slot` selector with `.tag-chip`, including
the Enter-key latency probe. With the same `--grep` and `--workers=1`
options, all three tests passed in Chromium and Firefox with exit code 0
in each engine. The application and fixtures were identical to the failing
run. The temporary spec was removed after verification.

### Acceptance criteria

- **AC-1:** Scope the spinner count, accessibility, reduced-motion, and
  width checks to tag chips in the row under test. Verify that a Play button
  with a preview indicator can coexist with one pending tag spinner and
  that the tag spinner count falls to zero after acknowledgement.
- **AC-2:** Scope the Enter-key latency probe to the submitted tag chip in
  the active tag editor. Verify that the recorded latency measures the
  appearance of the chip's spinner against the existing 50 ms limit.
- **AC-3:** Run `immediate-feedback.spec.cjs` in Chromium and Firefox. Verify
  that the tests still cover queueing with SSE blocked, preserved draft and
  focus, acknowledgement of removal, the accessible status announcement,
  and fixed status-slot width with reduced motion. Confirm the repair in
  GitHub Actions and record the run URL and the tested commit SHA.

### Fix and verification

The spec scopes its spinner and status-slot assertions to tag chips in the
History row. It checks that the Play button's preview indicator and one
pending chip spinner coexist, then checks that the chip spinner count reaches
zero after acknowledgement. The Enter-key probe matches the submitted tag
inside the active editor and measures feedback during the same keydown event.

- `passed` — `python3 tests/browser/run.py immediate-feedback.spec.cjs --workers=1`
  exited with code 0 in Chromium and Firefox. All nine tests passed in each
  browser, including the submitted chip's 50 ms latency check.
- `passed` — `python3 tests/run-area.py tags --layer browser` exited with
  code 0. All 20 Chromium tests passed.
- `passed` — `./tests/run-all.sh --unit` exited with code 0 on Python
  3.12.14 with `TMPDIR` on `/dev/shm`. The run reported 1,017 tests, nine
  skips, and 92.8% line coverage for `vdl.py`. The initial disk-backed run
  stopped after the 1,500-video asset queue test exceeded its deadline.
- `not_run` — GitHub Actions verification requires a published revision
  and repository access. The hosted run URL and tested commit SHA are pending.
