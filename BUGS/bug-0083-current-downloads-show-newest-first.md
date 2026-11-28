## 83. Current Downloads shows newest entries first

**Severity:** Low

**Status:** Fixed locally in version `0.69.1`. Chromium reproduced the bug on
the baseline. The browser regression passed in Chromium and Firefox after the
fix.

### Actual behavior

Current Downloads displays URL downloads newest first. A newly added download
appears above downloads that were added earlier, making the oldest open
download harder to find.

### Expected behavior

Current Downloads uses first-in-first-out (FIFO) display order. The earliest
added download appears at the top. Each new download appears below all earlier
downloads still in the drawer. Active and resumable downloads share this order.

### Reproduction steps

1. Add three distinct URL downloads in the order A, B, C. Use downloads that
   stay in Current Downloads long enough to inspect together.
2. Open Current Downloads and read the rows from top to bottom.
3. Compare the displayed order, C, B, A, with the expected order, A, B, C.

### Source evidence

On version `0.69.0`, `GET /api/current-downloads` returned rows from
`db_list_downloads`, which sorted by
`downloads.created_at DESC`. [`renderDownloadCollections`](../static/app.js#L6588)
filtered the collection for Current Downloads and passed the rows to the drawer
in their existing order.

### Fix

`GET /api/current-downloads` orders rows by creation time ascending and uses
SQLite row ID to preserve insertion order when timestamps match. The drawer
uses that order on page load and after live updates. The
[API regression](../tests/test_history_api.py) covers equal timestamps. The
[browser regression](../tests/browser/live-updates.spec.cjs) covers insertion,
status updates, page reload, and completion.

### Acceptance criteria

- **AC-1:** With A and B visible in submission order, add C and verify the
  drawer shows A, B, C from top to bottom.
- **AC-2:** Pause, stop, or continue a download that remains in the drawer.
  Verify its position relative to the other rows stays the same after the live
  update and after a page reload.
- **AC-3:** Let A finish. Verify A leaves the drawer and B remains above C.
