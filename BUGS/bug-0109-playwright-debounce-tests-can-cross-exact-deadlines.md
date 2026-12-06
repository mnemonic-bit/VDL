## 109. Playwright debounce tests can cross exact deadlines while the clock runs

**Severity:** Low. A test can report a false failure when it checks whether
a request was sent immediately before a debounce deadline.

**Status:** Fixed and verified locally in VDL `1.5.1`.

### Observed behavior

Bug 0056 reproduced a probe request arriving before the test had explicitly
advanced the full 500 ms. `page.clock.install()` left time advancing during
browser actions and assertions. The test added an explicit pause and passed
20 consecutive Chromium runs. [Bug 0056](bug-0056-debounce-browser-test-clock-kept-advancing.md)

The Library and History submission cases also installed a running clock
before the bug 0108 fix. Those cases now pause the clock and check the
2,500 ms deadline. The reported failure in bug 0108 was reordered text.
The investigation found no evidence that clock drift caused that symptom.
[Bug 0108](bug-0108-playwright-library-search-reorders-typed-characters.md)

### Expected behavior

For a test that asserts an exact debounce deadline, browser actions and
assertions consume no virtual time after setup. Explicit clock advances
determine when the request becomes due.

### Acceptance criteria

- **AC-1** Add shared Playwright test support that installs and pauses the
  clock before the action that starts a debounce. Use it in the
  [Download Options case](../tests/browser/download-options.spec.cjs#L118)
  and the [Library and History cases](../tests/browser/library-refresh-input.spec.cjs#L67).
- **AC-2** Run both specs directly. Verify that Download Options sends no
  probe at 499 ms and begins the probe at 500 ms. Verify that Library and
  History send no search at 2,499 ms and send one search at 2,500 ms.
- **AC-3** Verify that the shared setup leaves the production debounce
  intervals and the tests' request counts unchanged.

### Local verification

The Download Options, Library, and History cases use `installPausedClock`
before entering text. Both specs passed all 34 Chromium tests when run directly
with `python3 tests/browser/run.py download-options.spec.cjs library-refresh-input.spec.cjs`.
Download Options recorded no probe at 499 ms and started the probe at 500 ms.
Library and History each recorded zero searches at 2,499 ms and one search at
2,500 ms. The fix preserves the production intervals and request assertions.
