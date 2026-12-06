# Warn about slow downloads in Current Downloads

**Source:** User request following a stalled download queue  
**Status:** Implemented in VDL `1.3.0`

## Goal

Help users see when a running URL download is making little or no progress
and use the same measured speed for the row’s download speed and warning hint.
A connection can keep sending small amounts of data for longer than the socket
inactivity timeout and occupy a download slot while other downloads wait. [Download timeout and
recovery](../BUGS/bug-0069-downloads-remain-at-zero-bytes-without-recovery.md#resolution)

## Watchdog behavior

- Monitor each URL download on the server while its worker is in the media
  transfer phase, including a wait for the first media bytes once that phase
  starts. Start a fresh measurement window when a download enters or resumes
  media transfer. Clear the measurement and warning on pause, exit from media
  transfer, or worker exit. Queued downloads, source-information lookups,
  local post-processing, uploads, and imports are outside the measurement.
- Use a monotonic clock to divide each worker’s media transfer into consecutive
  ten-second intervals. For each interval, record the increase in the worker’s
  cumulative count of received media bytes. Record zero for an interval with
  no new bytes. Keep the 30 most recent completed intervals and the byte count
  for the interval in progress. Assign received bytes to intervals by their
  observation time so a delayed check leaves the interval boundaries intact.
- At each ten-second check, sum the byte increases in the last 30 completed
  intervals and divide by 300 seconds. Each new interval replaces the oldest
  one. Include audio, video, and fragments in the same measurement for the download.
  Count bytes fetched again on retries as transfer traffic and exclude bytes
  already present in a partial file when the worker starts. Use the same
  measurement with a configured bandwidth cap and in Unlimited mode.
- Run the ten-second checks while a network read is blocked or progress events
  are silent. Before 30 intervals are complete, calculate the row speed from
  the completed intervals by dividing their total bytes by their total duration.
  Leave the row speed unavailable until the first interval completes. A
  measured window with zero new bytes yields **0 B/s**.
- Show the warning when the unrounded five-minute average is below **1 KiB/s**
  (1,024 B/s). Clear it when the average reaches or exceeds that threshold.
  Evaluate the warning once the first 30 intervals are complete.
- Treat the warning as advisory. Download commands remain user-controlled and
  the scheduler continues to manage worker slots.

## Current Downloads speed and warning

- Show the server-measured speed in each monitored URL download’s expanded
  row details in Current Downloads. Update the displayed speed after each
  check, including for healthy downloads. When the warning is present, the
  speed display and hint show the same measurement. If the measurement is
  unavailable, omit the speed from the row.
- Place a yellow triangle with an exclamation mark immediately to the left of
  the Start/Stop control and the three-dot menu in the row’s action group.
  Keep the warning visible in collapsed and expanded rows, including at
  narrow drawer widths.
- Show an anchored hint on hover or keyboard focus. Let users open and close
  it by tapping the warning and dismiss it with Escape. Give the warning an
  accessible label of **Slow download** and associate the hint text with it.
  Opening the hint leaves the row’s disclosure state and download controls
  alone.
- Use the text **Average download speed over the past 5 minutes — 24 B/s**,
  substituting the latest measurement. Use **0 B/s** for a measured zero.
  Update an open hint when the next measurement arrives and close it when the
  warning clears.

## Implementation boundaries

- Track bounded, in-memory measurements per active worker. Record media bytes
  at a boundary that reports newly transferred data even if ordinary progress
  publication is delayed. For a transfer path that cannot report media byte
  counts, leave the measurement unavailable. A missing measurement produces
  no warning.
- Publish the measured speed and warning state through the existing authorized
  Current Downloads reads and Server-Sent Events, including when transfer
  progress is silent. Make the latest values available when the drawer opens
  or the page reconnects. Keep updates scoped to the current worker so an old
  worker cannot restore a speed or warning on a later transfer.
- Render the indicator in the row’s existing action group using the shared
  SVG-symbol convention. Preserve disclosure, focus, and pending download
  commands through row updates. [Feature 0071](feature-0071-collapsible-current-downloads.md)
  · [Download command acceptance and worker ownership](../ARCHITECTURE/immediate-feedback-for-server-backed-interactions.md#download-command-acceptance-and-worker-ownership)

## Acceptance criteria

| ID | Required result | Verification |
| --- | --- | --- |
| AC-01 | A running transfer is eligible for a warning after a full five-minute window. A silent media read reports 0 B/s within ten seconds of that point, even when it emits no progress events. | Use a fake monotonic clock, enter the media transfer phase, and hold the read. Check the warning just before five minutes and after the first eligible evaluation. |
| AC-02 | The row and warning hint use the sum of the last 30 ten-second byte increases. A total of 7,200 bytes reports 24 B/s. An average of exactly 1,024 B/s clears the warning. | Advance the fake clock through 30 intervals with varying byte increases, including zero. Add a 31st interval and verify that the first interval drops out. Check the threshold and recovery with Unlimited and a positive cap. |
| AC-03 | Queued, probing, paused, post-processing, and finished downloads have no warning. A resumed download begins a new five-minute window. | Exercise phase changes, including pause and resume with a partial file. Check that the warning clears and that existing file bytes do not enter the new measurement. |
| AC-04 | A yellow triangle with an exclamation mark appears immediately before the Start/Stop and three-dot controls in both disclosure states. Its hint is available by pointer, keyboard, and touch. | Inspect both row layouts at a narrow viewport. Open and dismiss the hint through each input method and confirm the download controls remain reachable. |
| AC-05 | The warning and hint update during a quiet transfer, and a reload or reconnect shows the current warning and speed. | With the drawer open, advance the server clock while suppressing normal progress updates. Observe the warning, reopen the drawer, reload, and confirm the same server-measured speed. |
| AC-06 | Each active row shows its own measured speed before and after the first five minutes. A healthy row shows the measured speed without a warning. | Run two transfers with different byte increases and supply different instantaneous speeds through their progress callbacks. Verify each row uses its own sampled average. Check that the first speed appears after ten seconds and that a healthy row still updates after the full window. |

Use the existing bandwidth and download-lifecycle test fixtures for server
coverage. Use the Current Downloads browser cases for placement, hint
behavior, and live updates.
