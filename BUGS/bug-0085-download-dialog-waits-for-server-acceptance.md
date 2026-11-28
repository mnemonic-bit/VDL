## 85. Download dialog waits for server acceptance and shows a success notice

**Severity:** Medium

**Status:** Open. Verified against commit `67f3c77` (version `0.69.0`) on 2026-11-28.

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

`submitDownloadRequest` already submits `download.submit` through the shared
mutation coordinator on supported servers. The dialog stores a single
`downloadSubmission` record, and the app neither projects that intent into
Current Downloads nor lets another submission use the dialog while the record
is unresolved. `finishDownloadSubmission` closes the dialog on acknowledgement.
`renderDownloadSubmission` renders submission messages and controls in both the
dialog and `#downloadSubmissionSummary`. The page summary sits above the footer
and is visible when there is a submission message and the dialog is closed.
The compatibility path starts a direct asynchronous POST and uses the same
acknowledgement handler. [Submission and acknowledgement](../static/app.js#L1346) · [Notice rendering](../static/app.js#L1313) · [Page markup](../templates/index.html#L1044) · [Compatibility request](../static/app.js#L1397)

The reported symptoms require changes to client admission, row rendering,
and reconciliation. The supported endpoint already saves the download, attempt,
job and receipt before dispatching work. Its acknowledgement supplies the
identities needed to mark the local row as saved. SSE change events trigger
collection refreshes for worker updates. No server protocol change is indicated
by this investigation. The broader requirement is for server-backed interactions
to queue requests in the background. This report verifies the Download flow.
[Server acceptance](../vdl.py#L9325) · [SSE reconciliation](../static/app.js#L11221) · [Shared requirements](../FEATURES/feature-0051-immediate-feedback-for-server-backed-interactions.md#queueing-and-conflict-behavior)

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

- `passed` — Two existing Chromium checks in
  `download-submissions-feedback.spec.cjs` passed with delayed responses. They
  assert the current starting feedback, manual closure while pending, and an
  accepted summary after the response. Update those expectations when adding
  coverage for closure and row creation before acknowledgement.
- `not_run` — The bottom-of-list browser reproduction and AC-6 were documented
  from the user report and source review.
