## 88. Video cards stay visible while Delete waits for the server

**Severity:** Medium

**Status:** Fixed locally in version `0.69.6`. The original report reviewed
the user-reported behavior against commit `67f3c77` (version `0.69.0`).

### Actual behavior

Selecting **Delete** from a video card’s three-dot menu in the Library leaves
the card visible. A spinner and **Removing…** appear below the video
description. If the response is delayed, the card displays **Still waiting
for removal confirmation.** The card stays visible until the server confirms
the removal.

### Reproduction

1. Open the Library with a video you can delete.
2. Intercept `POST /api/remove/<id>` for the video and hold the response.
3. Open the video card’s three-dot menu and select **Delete**. Observe that
   the card remains visible with the spinner and **Removing…**.
4. Keep the response held for more than five seconds. Observe the waiting
   message below the description.

### Expected behavior and acceptance criteria

- **AC-1** Hold the removal response and block SSE. Select **Delete** once.
  Verify that one `entry.remove` request enters the server communication queue
  and that the card disappears from the current Library view on local queue
  admission, before a response or SSE event arrives.
- **AC-2** Keep the response held beyond five seconds. Verify that the card
  stays hidden and the UI shows neither a removal spinner with **Removing…**
  nor a delayed waiting message for the request.
- **AC-3** While the request is pending, deliver a collection response that
  still contains the video. Verify that the card stays hidden. Release the
  request and let it succeed. Verify that the card stays absent after the
  next collection refresh and only one removal request was sent.
- **AC-4** Reject a separate removal request and return current server state
  in which the video is still accessible. Verify that the card returns with
  current data and the user can see that deletion failed. If the outcome
  cannot be confirmed, verify that removal recovery remains available.

### Baseline source findings

`deleteDownload` already submits `entry.remove` through the shared mutation
coordinator when the server supports the removal protocol. `removalStatusHtml`
renders the spinner and current status. The coordinator supplies the waiting
message after five seconds. [Delete handler and status rendering](../static/app.js) ·
[Delay timer](../static/mutations.js#L471)

The expected behavior supersedes Feature 0060’s pending-card rule for this
menu action. Local queue admission changes what the Library displays. Server
confirmation still establishes the deletion outcome.
[Feature 0060](../FEATURES/feature-0060-immediate-feedback-and-safe-entry-removal.md#user-visible-behavior)

### Implementation

The Library card menu passes its origin to the existing `entry.remove`
intent. The Library renderer omits the card while that intent is queued or
sending. The UI suppresses pending status for that intent. The confirmed entry
keeps its position and playback identity until the server establishes the
outcome. A rejection or conflict restores the card from the latest confirmed
state and requests a collection refresh. An unknown outcome exposes the
existing recovery controls.

### Verification

- `failed` on the baseline. The Chromium regression observed a visible card
  while the request was held and SSE was blocked.
- `passed` after the fix. Chromium and Firefox exercised immediate hiding,
  a stale collection response, the five-second timer, rejection with updated
  Library data, and recovery of an unknown outcome.
  [Browser regressions](../tests/browser/entry-removal-feedback.spec.cjs)
- `passed`. The focused entry-removal, history, and live-refresh run passed
  95 Python and 23 Node tests.
- `failed` on the first focused Chromium run. 124 of 125 tests passed. The
  viewport test in `asset-demand.spec.cjs` exceeded its 10-second deadline.
  The same test exceeded its deadline on the baseline and passed twice on the
  fixed code in isolation.
- `passed`. `python3 tests/run-area.py --check` validated the test-area map.
- `passed`. `./tests/run-all.sh --unit` ran 991 cases with nine skips and
  93.2% `vdl.py` line coverage on Python 3.12. The first run stalled in the
  asset-queue test. The retry used a memory-backed temporary directory.
