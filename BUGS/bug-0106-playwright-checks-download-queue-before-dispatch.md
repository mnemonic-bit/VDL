## 106. Playwright checks download queue state before asynchronous dispatch

**Severity:** Medium. The failing Playwright shard blocks the Main validation
gate and image publication.

**Status:** Fixed locally in VDL `1.2.2`. Hosted verification is pending.
Reproduced locally on VDL `1.2.0` (commit `6269f34`). The regression first
reproduced on Feature 0073 (commit `6754666`, VDL `1.1.0`).

### Reported behavior

With one download holding the only slot, the Playwright test submits a second
download through the New download form while a Library refresh is held.
The form receives a successful response. The test immediately fetches
`GET /api/current-downloads` and finds the second download by the accepted ID.
The assertion at line 66 expects `status: 'starting'` and
`progress: 'Waiting for a download slot'`. The response contains
`status: 'starting'` and `progress: '0%'`. The assertion stops the test
before its dialog, badge, and row visibility checks.
[Failing test](../tests/browser/live-refresh-overload.spec.cjs#L42)

The supplied excerpt reports one failure and 217 passes. Local test enumeration
places this case in shard 3/4, which lists 218 tests. The hosted run also
reports a rename test failure in shard 4/4, tracked in
[Bug 0107](bug-0107-playwright-removes-entry-before-rename-commits.md).
GitHub lists both diagnostics artifacts. The artifact download requires
authentication, so the hosted trace and screenshot were unavailable.
[Main run](https://github.com/mnemonic-bit/VDL/actions/runs/46822347645)
[Shard 3/4](https://github.com/mnemonic-bit/VDL/actions/runs/46822347645/job/143259037557)
[Shard 4/4](https://github.com/mnemonic-bit/VDL/actions/runs/46822347645/job/143259037372)

### Cause

Feature 0073 lets the form submit with `X-VDL-Async: 1`. The server commits
the download with `starting` and `0%`, records the accepted submission,
and returns HTTP 202 without waiting for dispatch. The dispatch worker
subsequently calls `enqueue_download`, which writes
`Waiting for a download slot` and lets the scheduler check capacity.
`GET /api/current-downloads` can read the initial row between acceptance
and dispatch. The test treats acceptance as proof that the scheduler has
already queued the download.
[Client transport](../static/app.js#L1970)
[Submission insert](../vdl.py#L10726)
[Dispatch scheduling](../vdl.py#L10746)
[Scheduler enqueue](../vdl.py#L7589)

The controlled API check reproduced the transition with no browser or
Library request. The first download held the only slot throughout the
check. Before dispatch, the second download had `can_start: false`; after
dispatch it reported the queue message and `can_start: true`. The frontend
uses the queue message to identify rows that wait for a slot. The original
failure establishes an early API read, while the browser probe below
verified that Current Downloads renders while the Library request is held.
[Current Downloads API](../vdl.py#L11174)
[Queue row rendering](../static/app.js#L6069)
[Feature 0073 acceptance contract](../FEATURES/feature-0073-isolate-server-work-from-request-handling.md#acceptance-and-outcomes)

### Local reproduction

Run the current spec with Chromium and a Python 3.12 environment that has
the VDL dependencies installed.

```bash
python3 tests/browser/run.py live-refresh-overload.spec.cjs \
    -g 'a queued download accepted through the form appears while Library is delayed' \
    --repeat-each=10
```

| Revision or probe | Result | Observation |
| --- | --- | --- |
| `85d1e7b`, before Feature 0073 | `passed` | All 3 Chromium repetitions passed. |
| `6754666`, Feature 0073 | `failed` | All 3 Chromium repetitions returned `0%` at line 66. |
| `6269f34`, unmodified spec | `failed` | All 10 Chromium repetitions returned `0%` at line 66. |
| `6269f34`, controlled API probe | `passed` | Held `_dispatch_download_command` before enqueue. The response was HTTP 202 with operation status `accepted`. Current Downloads returned `starting`, `0%`, and `can_start: false`. After releasing dispatch, the row reported `Waiting for a download slot` and `can_start: true` while the first worker still held the slot. Omitting the async header let the request wait for dispatch and the first read showed the queue state. |
| `6269f34`, temporary browser probe | `passed` | All 5 repetitions passed when the dialog, badge, and row checks ran before a bounded poll for queue state. All 3 additional repetitions passed with an explicit check that Playwright had intercepted the Library request before opening the form. |

### Acceptance criteria

- **AC-1** Hold the sole download slot and confirm that a Library request is
  held. Submit a second download through the form. Verify that the dialog
  closes, the Current Downloads badge shows `2`, and the accepted row is
  visible before releasing the Library request.
- **AC-2** Use a bounded poll for the accepted ID to verify the scheduler
  transition to `starting`, `Waiting for a download slot`, and
  `can_start: true` while the first download still holds its slot. Preserve
  HTTP 202 as acknowledgement of durable acceptance.
- **AC-3** Repeat the focused Chromium case and verify the corresponding
  GitHub Actions shard on the fix revision.

### Fix and verification

The Playwright case confirms that the first worker holds the sole download
slot and that the Library request is intercepted before form submission. It
checks the HTTP 202 acknowledgement, dialog dismissal, badge count, and
accepted row while the Library request remains held. A bounded poll then
checks the accepted row for the scheduler's queue state before either hold
is released.

- `failed` — On VDL `1.2.1`, the focused Chromium case returned `0%` on all
  three repetitions.
- `passed` — `python3 tests/browser/run.py live-refresh-overload.spec.cjs`
  passed all nine Chromium cases on the fix.
- `passed` — The focused case passed all ten Chromium repetitions with
  `--repeat-each=10` on the fix.
- `passed` — `python3 tests/run-area.py live-refresh --layer browser`
  passed all 66 Chromium cases.
- `passed` — `./tests/run-all.sh --unit` ran 1,066 tests with 10 skips on
  Python 3.12.14. Line coverage for `vdl.py` was 92.4%.
- `passed` — `python3 tests/browser/run.py --shard=3/4` passed all 218
  Chromium cases locally with Python 3.12.14 and Node.js 24.8.0.
- `not_run` — Hosted verification requires a GitHub Actions run on the
  published fix revision.
