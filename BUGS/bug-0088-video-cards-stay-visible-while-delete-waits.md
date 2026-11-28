## 88. Video cards stay visible while Delete waits for the server

**Severity:** Medium

**Status:** Open. User-reported behavior reviewed against commit `67f3c77`
(version `0.69.0`).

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

### Source findings

`deleteDownload` already submits `entry.remove` through the shared mutation
coordinator when the server supports the removal protocol. `removalStatusHtml`
renders the spinner and current status. The coordinator supplies the waiting
message after five seconds. [Delete handler](../static/app.js#L3415) ·
[Status rendering](../static/app.js#L3328) ·
[Delay timer](../static/mutations.js#L471)

The expected behavior supersedes Feature 0060’s pending-card rule for this
menu action. Local queue admission changes what the Library displays. Server
confirmation still establishes the deletion outcome.
[Feature 0060](../FEATURES/feature-0060-immediate-feedback-and-safe-entry-removal.md#user-visible-behavior)

### Verification

- `passed` — Source review confirmed the pending spinner and delayed message.
  Existing browser tests assert that the card remains visible before
  acknowledgement and shows a waiting message after five seconds.
  [Pending card check](../tests/browser/entry-removal-feedback.spec.cjs#L52) ·
  [Delayed response check](../tests/browser/entry-removal-feedback.spec.cjs#L335)
- `not_run` — Browser reproduction and acceptance checks were not run for
  this documentation change.
