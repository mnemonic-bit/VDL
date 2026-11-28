## 83. Current Downloads shows newest entries first

**Severity:** Low

**Status:** Open. Source reviewed at commit `67f3c77` (version `0.69.0`) on
2026-11-28. Browser reproduction is `not_run`.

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

[`GET /api/current-downloads`](../vdl.py#L9738) returns rows from
[`db_list_downloads`](../vdl.py#L3354), which sorts by
`downloads.created_at DESC`. [`renderDownloadCollections`](../static/app.js#L6588)
filters the collection for Current Downloads and passes the rows to the drawer
in their existing order.

### Acceptance criteria

- **AC-1:** With A and B visible in submission order, add C and verify the
  drawer shows A, B, C from top to bottom.
- **AC-2:** Pause, stop, or continue a download that remains in the drawer.
  Verify its position relative to the other rows stays the same after the live
  update and after a page reload.
- **AC-3:** Let A finish. Verify A leaves the drawer and B remains above C.
