## 85. Download dialog waits for server acceptance and shows a success notice

**Severity:** Medium

**Status:** Fixed locally in version `0.69.3`. The original behavior was
verified against commit `67f3c77` (version `0.69.0`) on 2026-11-28.

### Actual behavior

After the user pastes a supported URL and clicks **Download**, the dialog stays
open with **Starting download…** while `POST /api/download` is pending.
Current Downloads has no local row for the request. The dialog also blocks a
second submission while the first remains unresolved.

On acceptance, the dialog closes if it still shows the submitted draft. The
user reported scrolling to the bottom of the main video list and finding
“Download request accepted. Worker status updates separately.” followed by a
**Dismiss** button above the footer. The accepted message is retained and also
appears inside the dialog if the user opens it again to paste another URL.

### Reproduction

1. Open the Download dialog and paste a supported URL.
2. Wait for the options probe to finish and **Download** to become enabled.
3. Block SSE and intercept `POST /api/download` before it reaches the server.
4. Click **Download** once. Observe that the dialog stays open while the POST
   is held. Close the dialog manually and open Current Downloads. Verify that
   the list has no row for the request, then close the drawer.
5. Release the POST and let it succeed. Scroll to the bottom of the main video
   list. Observe the message and **Dismiss** button above the footer.
6. Reopen the Download dialog and paste another URL to observe the retained
   notice there.

### Cause and scope

Feature 0058 introduced this presentation in commit `f66c431`. Its spec made
the local pending row optional. Bug 0059 fixed a draft race under the previous
rule that the dialog closed on successful acceptance. The current requirement
moves closure to local queue admission. [Feature 0058](../FEATURES/feature-0058-durable-acceptance-for-new-downloads.md#user-visible-behavior) · [Bug 0059](bug-0059-download-dialog-remains-open-after-submission.md)

The Download dialog used a single `downloadSubmission` record. The record
blocked later submissions and stayed invisible in Current Downloads.
`finishDownloadSubmission` closed the dialog on acknowledgement.
`renderDownloadSubmission` showed feedback inside the dialog and above the
footer under `#downloadSubmissionSummary`. The compatibility path used the
same acknowledgement handler after a direct asynchronous POST.

The reported symptoms require changes to client admission, row rendering,
and reconciliation. The supported endpoint already saves the download, attempt,
job and receipt before dispatching work. Its acknowledgement supplies the
identities needed to mark the local row as saved. SSE change events trigger
collection refreshes for worker updates. The existing response supplies the
identities needed to reconcile the Download dialog's submissions.
[Server acceptance](../vdl.py#L9325) · [Shared requirements](../FEATURES/feature-0051-immediate-feedback-for-server-backed-interactions.md#queueing-and-conflict-behavior)

### Fix

The Download dialog closes as soon as the page admits the draft. Current
Downloads shows the captured input and request status for each submission.
The drawer also owns rejection and recovery controls. A local admission
refusal keeps the draft in the dialog and explains the refusal there.
[Local admission](../static/app.js#L1431)

A correlated acknowledgement binds the pending row to the canonical download
ID. If a collection arrives first, its worker row and the unconfirmed request
can appear together until acknowledgement supplies the matching ID. A Current
Downloads read started after acknowledgement retires the saved placeholder
even if the worker has already left the active collection. Reload discards
local requests and reads server state without replaying any submissions.
[Current Downloads rendering](../static/app.js#L6774)

### Acceptance criteria

- **AC-1** Hold `POST /api/download` and block SSE. Click **Download** with a
  valid draft. Verify that the dialog closes on local queue admission, before
  either network signal arrives, and that Current Downloads already contains
  one pending row when opened. The drawer stays closed if it was closed before
  submission. The pending row indicates that server persistence is unconfirmed.
- **AC-2** Keep the first response held. Reopen the dialog and submit a second
  valid draft. Verify that it closes again and that each submission has its
  own pending row and captured URL and options. Repeated activation of one
  draft creates a single request.
- **AC-3** Deliver a correlated acknowledgement while SSE is blocked. Verify
  that the same row is marked **Saved on server** or loses its pending
  indicator. Restore SSE and verify that worker updates apply to the same
  download without duplicate rows. Repeat with an authorized collection
  update arriving before the acknowledgement. Verify that no success notice or
  **Dismiss** button appears, and that any newer dialog draft stays intact.
- **AC-4** Return a definite rejection, then separately simulate an unknown
  outcome. Verify that Current Downloads shows the corresponding failure or
  unconfirmed state and provides access to the submitted input or applicable
  recovery actions. Verify that neither outcome shows **Saved on server** or
  automatically reopens the dialog. If local admission itself is refused,
  verify that the dialog retains the draft and explains the refusal.
- **AC-5** Prevent transmission and confirm a pending row appears. Reload and
  verify that the row is gone and the page does not replay the POST. Repeat
  after the server has accepted a request and verify that the refreshed server
  state shows the download once. [Feature 0051 lifecycle](../FEATURES/feature-0051-immediate-feedback-for-server-backed-interactions.md#lifecycle-limits-and-operational-behavior)
- **AC-6** Submit a valid download and keep Current Downloads closed. Hold the
  POST and scroll to the bottom of the main video list. Repeat the check after
  acceptance, after a definite rejection, and after a timeout in separate
  runs. Verify that the list remains scrollable throughout and the main view
  shows no download request summary, status message, **Dismiss** button, or
  recovery controls. The request runs or times out in the background, and the
  user can open Current Downloads to check its state.

### Verification

- `failed` on the baseline — With the POST held, the Chromium regression
  expected a closed dialog and found it open.
- `passed` — The affected Chromium areas ran 233 cases. The submission
  regressions covered AC-1 through AC-6, including both orders of arrival,
  an empty Current Downloads read started before acknowledgement, and Library
  scrolling after acceptance, rejection, and timeout.
  [Submission regressions](../tests/browser/download-submissions-feedback.spec.cjs)
- `passed` — Seven targeted Firefox cases covered immediate admission,
  independent requests, stale and fresh reads, rejected input recovery, and
  Library scrolling.
- `passed` — The affected Python and Node areas ran 197 and 62 cases,
  respectively. `python3 tests/run-area.py --check` passed.
- `passed` — `./tests/run-all.sh --unit` reported 991 cases, with nine skips,
  and 93.2% `vdl.py` line coverage on Python 3.12.
