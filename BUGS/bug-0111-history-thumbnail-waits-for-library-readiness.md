## 111. History can miss a finished thumbnail when Library readiness arrives late

**Severity:** Medium. The Playwright failure blocked the deterministic
validation gate and image publication. A controlled browser reproduction
left a History thumbnail blank until History fetched its rows again. The
frequency in deployed VDL is unknown.

**Status:** Fixed locally in VDL `1.6.2`. GitHub Actions verification of
the fix is pending. The timing of the original hosted failure remains
unconfirmed.

### GitHub Actions evidence

| Field | Value |
|---|---|
| Workflow | [Main #79, run 49633725146](https://github.com/mnemonic-bit/VDL/actions/runs/49633725146) |
| Attempt and revision | Attempt 1, `3db51c05b1b77fb011c5666fae6fc1bbfeba302e` |
| Job | [Validation / Playwright (1/4), job 152861847527](https://github.com/mnemonic-bit/VDL/actions/runs/49633725146/job/152861847527) |
| Step | Run Playwright shard |
| Command | `python tests/browser/run.py --shard=1/4` with `VDL_PYTHON=python` |
| Result | 1 failed, 228 passed in 4.8 minutes, exit code 1 |
| Diagnostics | [playwright-failure-diagnostics-1-attempt-1](https://github.com/mnemonic-bit/VDL/actions/runs/49633725146/artifacts/16923899880) |

The case initializes a finished attempt with available media and a cached
thumbnail (`good`), a failed attempt (`bad`), and an active attempt with
a partial file (`partial`). It expects a thumbnail request for `good` and
none for `bad` or `partial`. The supplied log shows that all three rows
rendered. The test stopped at the positive request assertion, before the
negative request check or the desktop and mobile layout assertions.
[Browser case](../tests/browser/attempt-history.spec.cjs#L268)
[History thumbnail contract](../FEATURES/feature-0036-add-download-attempt-history.md#history-page-and-row-design)

```text
Error: expect(received).toBeTruthy()
Received: false
- Timeout 3000ms exceeded while waiting on the predicate
279 | await expect.poll(() => thumbnails.some(url => url.includes('/good?'))).toBeTruthy();
```

GitHub lists the artifact, but the download API returned HTTP 401 and the
job log API returned HTTP 403. The supplied excerpt lists `test-failed-1.png`,
`error-context.md`, and `trace.zip` in
`test-results/run-3730b63f0ff040e0add357e58d4a5eef/attempt-history-attempts-s-7e59f-e-media-requests-thumbnails/`.
The hosted screenshot, error context, trace, and request timing were
unavailable for inspection.

### Analysis

`GET /api/history` provides `library_id` for a finished attempt with
available media. `attemptRowHtml` passes that ID to `assetImage`, which
looks up thumbnail readiness in the client’s Library snapshot and
catalog. Until that lookup returns `ready`, the History image has no
`src`. Opening History hides Library, and the asset-demand scan stops
including Library cards while that view is hidden. Library and History
refresh independently, so a History row can render before the Library
response that knows the thumbnail is ready. Adopting that Library
response does not rebuild the History row.
[History API](../vdl.py#L11511)
[History row](../static/app.js#L6425)
[Readiness lookup and demand](../static/app.js#L227)
[Library snapshot adoption](../static/app.js#L7395)

The original case collected thumbnail requests from the whole page,
starting before seeding and before opening History. A Library thumbnail
request could satisfy the assertion. The route returned HTTP 404 for
each request, leaving image display unverified. The failed run occurred
on the Feature 0066 commit. The same controlled timeout on its parent
establishes that the readiness ordering dependency predates that commit.
[Browser case](../tests/browser/attempt-history.spec.cjs#L268)
[Feature 0066](../FEATURES/feature-0066-immediate-feedback-for-duplicate-index-refresh.md)

### Local reproduction

Run the original case on `3db51c0` with installed Playwright Chromium and
a Python 3.12 environment containing the VDL dependencies.

```bash
VDL_PYTHON=/path/to/venv/bin/python python3 tests/browser/run.py \
    attempt-history.spec.cjs -g 'attempts stay in full width rows' --repeat-each=10
```

- `passed` — The unchanged case passed 20 of 20 on `3db51c0` with
  Chromium, Playwright 1.63.0, Python 3.12.14, and Node.js 22.23.5. It
  passed 10 of 10 with the workflow’s Node.js 24.8.0.
- `failed` — In a temporary copy of the case, finish an initial
  `fetchHistory()` before seeding. Use Playwright routing to fetch and
  hold any `/api/library?...` response whose `items` contain `good`.
  Allow `/api/history` to complete. Confirm the held response reports
  `good.assets.thumbnail = ready`. Keep the response held through the
  original thumbnail poll. The poll timed out in all three repetitions
  on each revision with Node.js 24.8.0. History had an image for `good`
  with `data-asset-state="queued"` and no `src`.
- `failed` — With only `good` seeded on `3db51c0`, the held-response
  probe timed out at the same assertion. The image was inside the
  viewport at y=316 in a 720 px viewport and still had no `src`.
- `passed` — In three further repetitions on `3db51c0`, release the held
  response after History renders and wait until `assetState('good')`
  reports `ready`. The History image still had no `src` when the
  original poll timed out. Calling `fetchAttemptHistory()` then triggered
  the thumbnail request in each repetition.
- `inconclusive` — The forced response order explains the local symptom.
  The hosted trace is needed to verify the response order and establish
  whether Chromium received an image `src` before the timeout.

### Acceptance criteria

- **AC-1** Exercise History before the Library response for a finished
  attempt with available media. After readiness becomes available, verify
  the History row requests the thumbnail while History stays open and
  without a second navigation or manual reload.
- **AC-2** Scope the positive request assertion to the History view so a
  Library request cannot satisfy it. Verify no thumbnail requests for
  failed or active attempts. Preserve the full-width layout and
  diagnostic disclosure checks at 1000 px and 375 px.
- **AC-3** Run the focused History browser case and verify the corresponding
  GitHub Actions shard on the fix revision.

### Fix

After the client adopts a Library snapshot, it applies ready thumbnail
states to existing History images using the same image update as asset
events. History keeps the current rows and displays the thumbnail without
another History request.
[Thumbnail reconciliation](../static/app.js#L261)

The regression holds the ready Library response until History renders,
then verifies that the finished attempt's History image requests and
decodes the cached thumbnail. It checks that failed and active attempts
make no thumbnail requests and tests the row layout and diagnostic
disclosure at both 1000 px and 375 px.
[History browser regression](../tests/browser/attempt-history.spec.cjs#L268)

### Fix verification

- `failed` on baseline `1337451` in two runs. The History image still had
  no `src` after the held Library response was released.
- `passed`. `python3 tests/browser/run.py attempt-history.spec.cjs` ran
  all 11 History browser tests.
- `passed`. `python3 tests/run-area.py history thumbnails asset-queue
  --layer python --layer browser` ran 94 Python tests and 78 Chromium tests.
- `passed`. `./tests/run-all.sh --unit` ran 1,087 tests with 11 skips
  and 92.4% `vdl.py` line coverage on Python 3.12.
- `not_run`. GitHub Actions shard 1/4 requires a published fix revision.
