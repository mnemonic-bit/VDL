## 107. Playwright removes an entry before its asynchronous rename commits

**Severity:** Medium. The failing Playwright shard blocks the Main validation
gate and image publication.

**Status:** Fixed locally in VDL `1.2.4`. The reported assertion first
reproduced under controlled timing on VDL `1.2.0` (commit `6269f34`).
The hosted removal status and response body are unavailable.

### Reported behavior

In Playwright shard 4/4, `deletion and authentication reset fence late rename
callbacks` failed at line 458 of `rename-feedback.spec.cjs`. The test holds
the rename response for `rename-deleted` and sends an empty
`POST /api/remove/rename-deleted`. Playwright reports that `response.ok()`
is false. The assertion ends the case before it verifies deletion or resets
the session for the second half of the case. The supplied excerpt reports
one failure and 218 passes. GitHub lists the diagnostics artifact and
requires authentication to download it.
[Failing test](../tests/browser/rename-feedback.spec.cjs#L449)
[Playwright shard 4/4](https://github.com/mnemonic-bit/VDL/actions/runs/46822347645/job/143259037372)

### Reproduced cause

The test needs a committed rename whose acknowledgement has yet to reach the
page. The `gateRename` helper's `afterCommit: true` option holds the first
response from `route.fetch()`. Since Feature 0073, the form sends
`X-VDL-Async: 1` and the rename POST returns HTTP 202 after durable admission.
The client normally polls the mutation status URL for the terminal result.
Holding the POST response can leave the test past its gate while the rename
worker still has a pending write.
[Rename response gate](../tests/browser/rename-feedback.spec.cjs#L32)
[Async acknowledgement](../vdl.py#L749)
[Client status polling](../static/app.js#L1970)

The empty removal POST captures the entry's current `removal_revision` at
admission. The dispatcher can accept removal while rename owns the entry, and
starts removal execution after rename releases the shared resource. When the
rename updates `display_filename`, the database trigger advances
`removal_revision`. Removal rechecks the captured revision and returns HTTP
409 with `Entry changed; review the current state` before inventory and file
retirement. In the controlled run, the captured revision was `2` and the
response reported revision `3` and outcome `conflicted`.
[Shared resources](../vdl.py#L636)
[Dispatch eligibility](../command_dispatch.py#L148)
[Removal admission](../vdl.py#L3469)
[Rename write](../vdl.py#L2795)
[Revision trigger](../vdl.py#L1141)
[Removal execution check](../vdl.py#L3242)

Bug 0106 concerns an early read of download queue progress. This case concerns
a removal rejected after an intervening rename changed the entry revision.
Bug 0103 reproduced a different HTTP 409 during removal, when thumbnail
publication changed the file inventory.
[Bug 0106](bug-0106-playwright-checks-download-queue-before-dispatch.md)
[Bug 0103](bug-0103-container-smoke-upload-removal-conflicts-with-thumbnail.md)

### Local verification

Run the focused case with Chromium and Python 3.12 with the VDL dependencies
installed.

```bash
python3 tests/browser/run.py rename-feedback.spec.cjs \
    -g 'deletion and authentication reset fence late rename callbacks' \
    --repeat-each=15
```

- `passed` — The unmodified case passed all three repetitions on
  `85d1e7b`, before Feature 0073. The rename POST returned HTTP 200.
- `passed` — The unmodified case passed all 15 repetitions on `6269f34`.
  The rename POST returned HTTP 202 and the removal POST returned HTTP 200
  on each run.
- `failed` — An isolated Chromium fixture held the rename worker after
  `_assert_no_pending_rename` and before the display-name write. The
  fixture released the worker after `_admit_removal_mutation` returned.
  The original removal success assertion failed on all three repetitions.
  Each response returned HTTP 409 with the revision conflict above.
- `passed` — A temporary browser variant allowed HTTP 202 through and held
  the HTTP 200 status response with operation status `succeeded` and
  revision `3`. On all three repetitions, removal returned HTTP 200 and
  the existing fence assertions passed after the terminal response was
  released. The authentication reset checks also passed.

### Acceptance criteria

- **AC-1** Allow the initial HTTP 202 through. Hold the successful terminal
  result from the rename mutation status request and verify that the rename
  committed before issuing the removal POST.
- **AC-2** Verify that removal returns HTTP 200. Release the held terminal
  rename result after the row disappears and verify that neither the row nor
  its client snapshot returns. Keep the existing authentication reset checks.
- **AC-3** Include the removal status and public response error in any
  unexpected test failure. If the shared `gateRename` helper changes, run
  the full rename feedback spec to verify its other `afterCommit` caller.
  Verify the corresponding hosted shard on the fix revision.

### Fix and verification

`gateRename` forwards HTTP 202 so the page can poll the mutation status.
The helper holds the first successful terminal receipt for the
matching mutation. The deletion case verifies the committed display name
before requesting removal. It reports the HTTP status and any public error
if removal fails. After the row disappears, the test releases the receipt
and checks that the row and its client snapshot stay absent. The
authentication reset assertions still exercise the original late request.

- `failed` — With the rename worker held, all three repetitions of the
  original spec on `50f5975` returned HTTP 409. Removal captured revision
  `2`, and the committed rename advanced it to `3`.
- `passed` — All three repetitions of the corrected spec passed with the
  same worker hold. Removal captured revision `3` and returned HTTP 200
  before the browser received the held rename receipt.
- `passed` — `python3 tests/browser/run.py rename-feedback.spec.cjs`
  passed all 20 Chromium cases, including both callers of the revised gate.
- `passed` — `python3 tests/browser/run.py --shard=4/4` passed all 221
  Chromium cases locally with Python 3.12.14 and Node.js 24.8.0.
- `passed` — `./tests/run-all.sh --unit` ran 1,072 tests with 10 skips on
  Python 3.12.14. Line coverage for `vdl.py` was 92.4%.
- `not_run` — Hosted verification requires a GitHub Actions run on the
  published fix revision.
