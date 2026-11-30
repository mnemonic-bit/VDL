## 102. Current Downloads shows routine status text and queued downloads lack Start

**Severity:** Medium

**Status:** Fixed locally in version `1.0.8`. Behavior refined with the reporter on 2026-11-29.

**Baseline:** Version `1.0.7`, commit `9d2f265`.

### Actual behavior

Current Downloads shows routine status text next to the primary button and
**More actions**, including **Waiting for a download slot** and **Downloading**.
A queued download shows the Pause icon on its primary button, which currently
sends **Stop** and takes the download out of the queue. The row offers no way
to start the queued download on demand. The separate **Pause** command leaves
an admitted worker alive and holding both download slots.

### Reproduction steps

1. Set the global concurrent download limit to one. Start a URL download A
   that will stay active long enough to inspect.
2. Submit URL download B while A is active. Open Current Downloads and inspect
   the area between each title and the action buttons.
3. Check that A shows **Downloading** and B shows **Waiting for a download
   slot**. Inspect B's primary button for the Pause icon and **Stop** label.
4. Activate B's primary button. Check that it stops B's queued work while A
   keeps the slot.

The baseline behavior was reported by the user and corroborated by source
inspection. The Chromium regression on the baseline failed because the queued
row was missing **Start download**.
[Row controls and status](../static/app.js#L5837) ·
[Worker admission](../vdl.py#L6798) · [Stop and Pause endpoints](../vdl.py#L9871)

### Expected behavior

#### Current Downloads controls

- Remove routine worker status text beside the action buttons in collapsed and
  expanded rows. Keep download details, progress, errors, and submission,
  command, and removal feedback available. A download waiting for capacity
  still defaults to collapsed.
- Show a Play icon with the accessible name **Start download** for a queued
  or manually paused URL download. Show a Pause icon with the accessible name
  **Pause download** for an eligible running URL download. Put **Pause** on the
  primary button only. A queued download has no Pause action.
- **Pause** releases the worker's slots, preserves partial data, and keeps the
  row in Current Downloads. The paused download waits for the user to press
  **Start**. Apply the same paused state to a download that gives up its slot
  for another download. Offer Pause and allow automatic displacement only when
  Start can continue from partial data. A download that requires a fresh
  Firefox submission still offers **Remove**.

#### Start and slot selection

- If both concurrency limits permit admission, start the selected download
  without displacing another download. Ordinary queue admission continues to
  start the oldest eligible waiting download automatically.
- If a limit blocks Start, pick the most recently started eligible worker owned
  by the same account. If the selected download's source-host limit is full,
  pick a worker from that host. If only the global limit is full, consider
  workers from any host. Pause at most one worker, and only if releasing its
  slots makes room under both limits. If no eligible worker can make room,
  leave the selected download queued and explain why it could not start.
- Request the switch immediately and show feedback while the other worker
  releases its slots. Give the selected download priority for the released
  capacity and show that it is starting when the scheduler admits it.
  Enforce both limits throughout the switch.
- Treat a same-row double-click as one action, including when the first click
  changes Start to Pause before the second click arrives.
- When one account requests Start for B and then C and both need the same
  capacity, the latest feasible request wins. If B has yet to start, leave B
  queued and give C priority for that slot. If B has started and C needs its
  slot, pause B so C can start. Let both run if both fit. If C cannot start
  under the slot and ownership rules, keep B's request in effect, leave C
  queued, and explain why C could not start.

#### Remove

- Replace **Stop** with **Remove** in **More actions** for queued, running,
  and paused URL downloads. Ask for confirmation and explain that Remove
  deletes the download and its files and keeps the History record.
- On confirmation, take the download out of the queue, wait for any active
  worker to release its files, and delete the download's owned files,
  including partial data, and live database records.
- Keep the latest attempt visible in History with the **Removed** status and
  no **Start**, **Continue**, or **Retry** action. Preserve earlier attempt
  outcomes.

These requirements supersede the Current Downloads status and action rules in
Feature 0071 and the visible queue label and slot-retaining Pause rules in
Feature 0038 for the affected URL download controls. Keep the existing command
and removal feedback contracts for pending or uncertain outcomes.
[Feature 0071](../FEATURES/feature-0071-collapsible-current-downloads.md) ·
[Feature 0038](../FEATURES/feature-0038-limit-concurrent-downloads-per-server.md) ·
[Command and removal architecture](../ARCHITECTURE/immediate-feedback-for-server-backed-interactions.md)

### Acceptance criteria

| ID | Verification |
| --- | --- |
| AC-1 | Inspect collapsed and expanded queued, running, and paused rows. Verify that routine text is absent beside the actions, details and feedback remain available, and the primary button has the correct icon and accessible name. Confirm that a queued row defaults to collapsed and has no Pause action. |
| AC-2 | Pause a resumable running download with partial data. Verify that it stays in Current Downloads, releases both slots, and waits for Start even after capacity becomes available. Activate Start and verify that it continues from partial data. Verify that a queued download still starts automatically when capacity opens. |
| AC-3 | Start a queued download with spare capacity and verify no worker is displaced. Then test a full global limit, a full source-host limit, and both limits together with controlled workers. Verify victim selection by ownership, host, resumability, and most recent start time. Hold the victim during shutdown and verify the selected download shows pending feedback, starts only after release, and gets the slot ahead of ordinary queued work. |
| AC-4 | Block admission with only another account's workers, workers that require a fresh Firefox submission, or counts where one release is insufficient. Verify the selected download stays queued with an explanation and no other download is paused. Verify that ordinary scheduling still chooses the oldest eligible job without an explicit Start. |
| AC-5 | Double-click Start while the primary action changes to Pause. Verify that one action takes effect. Request Start for B and C in succession while B is waiting for a slot and again after B has started. Verify C wins the contested slot in both cases, both may run with sufficient capacity, and B's request survives if C cannot start. |
| AC-6 | Cancel a Remove confirmation and verify the download and files remain. Confirm removal of queued, running, and paused downloads, including an item with partial files and earlier attempts. Verify no file deletion occurs before the running worker releases its files. After confirmed removal, verify the live row and owned files are gone, the latest History attempt shows **Removed** without work actions, and earlier attempts retain their outcomes. |

Use the held-worker fixtures in the Current Downloads browser suite and
concurrency tests to control admission and release. Use the existing removal
and History suites to verify cleanup and retained attempts.
[Current Downloads browser tests](../tests/browser/current-downloads.spec.cjs) ·
[Concurrency tests](../tests/test_max_concurrent.py) ·
[Focused test areas](../tests/areas.json)

### Fix verification

- Chromium covered queued and running controls, Start during worker shutdown,
  and confirmed removal with the Removed History outcome. Chromium and Firefox
  both covered a second pointer click after Start changed to Pause.
  [Current Downloads tests](../tests/browser/current-downloads.spec.cjs) ·
  [Removal browser tests](../tests/browser/entry-removal-feedback.spec.cjs)
- Held-worker tests verified global and source-host limits, worker selection,
  Start priority, persistence of paused work, and file ownership during
  removal. A real yt-dlp transfer continued with a nonzero HTTP Range and
  preserved its History attempt after Pause and Start.
  [Concurrency tests](../tests/test_max_concurrent.py) ·
  [Removal tests](../tests/test_entry_removal.py) ·
  [Real media tests](../tests/integration/test_real_media.py)
- The Python 3.12 unit gate passed with 92.6% `vdl.py` line coverage. The
  wider Chromium selection passed 303 tests, the Node suite passed 385 tests,
  and the media suite passed all 10 tests.
