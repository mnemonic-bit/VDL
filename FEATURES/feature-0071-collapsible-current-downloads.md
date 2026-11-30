# Collapse Current Downloads rows

**Source:** User request to simplify the Current Downloads list\
**Status:** Implemented in version `0.72.0`\
**Baseline:** Commit `9836f0a`, application version `0.70.1`

[Bug 0102](../BUGS/bug-0102-current-downloads-status-and-queued-start.md)
defines the current URL download controls, including Start, Pause, and Remove,
and the status text shown beside them. The disclosure rules below still apply.

## Goal

Make a queue of downloads easy to scan when global or per-host concurrency
limits leave several items waiting for a slot. Let users collapse any item in
Current Downloads to a single row. Remove the Star button and the tag-entry
field from Current Downloads. [Feature 0038, download concurrency](feature-0038-limit-concurrent-downloads-per-server.md)

## Row presentation

- Place a disclosure button with a triangle at the leading edge of each row.
  Point the triangle right when collapsed and down when expanded. Give the
  button a row-specific accessible name and expose its state with
  `aria-expanded`. Support pointer activation, Enter, and Space. Keep focus on
  the button when it toggles the row.
- Show the download title, current status, and available download actions on a
  single line when collapsed. Use the source URL or filename when the title is
  unavailable. Truncate long labels as needed to keep the disclosure button,
  status, and actions usable at narrow drawer widths. Show **Waiting for a
  download slot** for queued downloads.
- Reveal the existing detail lines when expanded, including transfer metrics
  and requested format where available. Keep command, upload, removal, and
  submission feedback and recovery actions available from the collapsed row
  through its status and action controls. Apply disclosure to temporary
  submission rows as well, with their submission status visible and their
  options in the expandable details.
- Omit the Star button and the inline tag editor, including its **Add tag**
  affordance and editable chips, in both row states. Keep existing favorite
  and tag data and the controls on their other surfaces. This supersedes the
  Current Downloads editor placement in [Feature 0001](feature-0001-add-tags-to-entries.md)
  and the Current Downloads star placement in [Feature 0052](feature-0052-immediate-feedback-for-favorites.md).

## Disclosure state

- Default to collapsed when an accepted download is shown waiting for a slot.
  The baseline reports this condition with `status: starting` and
  `progress: Waiting for a download slot`. Use the queue condition to choose
  the default. An admitted download that is still starting and a submission
  waiting for server confirmation both default to expanded. [Queue admission](../vdl.py#L6765) ·
  [Current Downloads rendering](../static/app.js#L6815)
- Follow the current status until the user toggles a row. If a Waiting
  download starts, expand it automatically. If the user has toggled the row,
  preserve that choice as its status and progress change.
- Retain manual choices per item across live updates and drawer close and
  reopen in the same page session. Carry an explicit choice from a temporary
  submission row to its accepted download row. Clear choices when items leave
  Current Downloads or the account changes. Reapply the defaults on page reload.
- Keep disclosure local to the browser. Preserve the existing queue order,
  scheduling limits, drawer count, and download command behavior.

## Acceptance criteria

| ID | Required result | Verification |
| --- | --- | --- |
| AC-01 | Downloads waiting for a slot appear collapsed when first shown and after reload. An admitted download that is still starting opens expanded. | Hold an admitted download, submit another URL from the same host with a per-host limit of one and global capacity available, then open the drawer and reload. Check the disclosure states and the waiting row's visible title and status. |
| AC-02 | Every row toggles independently with a pointer, Enter, or Space. The collapsed layout stays on one line with a long title at a narrow viewport. | Toggle two rows, inspect the triangle direction, `aria-expanded`, and focus, and verify that detail content is hidden and visible actions remain reachable while collapsed. |
| AC-03 | A Waiting row expands on admission by default. An explicit choice survives status and progress updates and drawer reopening until page reload. | Release a slot for an untouched Waiting row and check that it expands. In a second run, expand and collapse the Waiting row before releasing the slot and check that it stays collapsed while its status updates. Reopen the drawer and reload the page to verify the choice lifetime. |
| AC-04 | Current Downloads offers neither a Star button nor a tag editor. Library favorite and tag controls still use existing saved values. | Inspect collapsed and expanded rows for the removed controls. Open an existing starred, tagged Library entry and verify that both values remain visible and editable there. |
| AC-05 | Collapsing a row preserves command and recovery access. A pending submission stays distinct from a download waiting for a slot. | Run a download command from a collapsed row and verify its feedback. Hold submission confirmation, exercise the existing recovery actions in the collapsed row, and verify that an explicit disclosure choice carries through to the accepted download. |
