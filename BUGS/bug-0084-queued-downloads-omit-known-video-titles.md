## 84. Queued downloads omit known video titles

**Severity:** Low

**Status:** Fixed locally in version `0.69.2`. Reproduced at the API on version
`0.69.0` and in Chromium on version `0.69.1`. The browser regression passed in
Chromium and Firefox after the fix.

### Actual behavior

The Download dialog shows the video title in the filename placeholder after
reading the source. If all download slots are occupied when the user submits
the download, Current Downloads shows `Waiting for a download slot` and omits
the title line. The missing title makes queued items harder to identify.

### Expected behavior

When the Download dialog has a title for the submitted URL, Current Downloads
shows that title on the queued row while it still reports
`Waiting for a download slot`. The title remains visible after a page reload
while the item is queued.

This report covers downloads submitted through the Download dialog after a
probe returns a title. Direct API and Firefox Companion submissions can enter
the queue without a prior title probe.

### Reproduction steps

1. Set the maximum number of concurrent downloads to one.
2. Start a download that will hold the slot long enough to inspect the queue.
3. Enter a second video URL in the Download dialog. Wait for the filename
   placeholder to show the second video's title.
4. Submit the second download while the first is still active.
5. Open Current Downloads. Inspect the row that says
   `Waiting for a download slot`.

### Confirmed cause

The Download dialog receives the title from `POST /api/probe` and uses it in
the filename placeholder. The submission sends the URL, selected format, and
optional custom filename. The server creates the row without a title and
dispatches the worker when a slot opens. The worker then runs its source probe
and saves the title. Current Downloads omits the title line when the row has
neither a title nor a filename.
[Dialog probe](../static/app.js#L1658) · [Submission payload](../static/app.js#L1285) ·
[Server insert](../vdl.py#L9392) · [Worker dispatch](../vdl.py#L6640) ·
[Worker title update](../vdl.py#L7235) · [Title rendering](../static/app.js#L5729)

With a mocked media source and the only slot occupied, `POST /api/probe`
returned the fixture title, but `GET /api/current-downloads` returned
`title: null` for the second download. Saving the title to that row made the
same API return it while the row still reported `Waiting for a download slot`.

### Fix

The Download dialog submits the title from the probe for the current URL. The
server saves it when creating the download and its initial History attempt.
Current Downloads can then show the title alongside the wait status and recover
both from the server after reload. The worker can update the title once it
probes the source.

The [browser regression](../tests/browser/download-submissions-feedback.spec.cjs)
probes two URLs in the same dialog and checks that the second URL's title
appears on its queued row before and after reload.

### Acceptance criteria

- **AC-1:** With the only download slot occupied, submit a URL whose probe
  returns a title. Verify that Current Downloads shows the title while the
  row still says `Waiting for a download slot`.
- **AC-2:** Reload the page while the item is still queued. Verify that Current
  Downloads shows the same title.
- **AC-3:** Probe URL A, replace it with URL B, and wait for URL B's probe to
  return a different title. Submit URL B and verify that its queued row shows
  URL B's title.
