# Configure History logging and media diagnostics

**Source:** User request and design discussion  
**Status:** Implemented in VDL `1.2.0`\
**Related:** [Feature 0022, Searchable Settings page](feature-0022-move-settings-to-a-searchable-page.md), [Feature 0048, Persistent system logs](feature-0048-upgrade-preview-caches-gradually-and-add-system-logs.md), and [Feature 0074, Browser-demand preview sequences](feature-0074-generate-preview-sequences-from-browser-demand.md)

## Goal

Let administrators control which messages VDL records in **History → Logs**
and how long VDL keeps them. At Debug level, show where time goes between a
user's media action, asset generation, and media delivery. A **thumbnail**
is the static preview image. A **preview sequence** is the generated video
played on hover.

## Logging settings

Add a dedicated **Logging** section to Settings with these controls.

| Setting | Values | Default on new and upgraded installations |
| --- | --- | --- |
| Log Level | Error, Warning, Info, Debug | Info |
| Log Retention | A positive whole number of days | 30 days |

- Show **Logging** in Settings navigation and search for administrators.
  Restrict the section and its values to administrators. Enforce the same
  authorization on the server for reads and writes of both settings. Reject
  a nonadministrator's write containing either setting before applying any
  part of the save.
- Store both values as installation-wide settings in the existing SQLite
  preferences store. Validate both values on the server. Reject unknown
  levels and invalid retention values without changing the saved settings.
  Activate the new values when the save succeeds and reuse them on restart.
- Apply the level when VDL records an event in **History → Logs**. Use the
  same threshold for existing system events and the new Debug events.
  Flask runtime logs, web-server access logs, and download-attempt history
  continue to use their existing paths and configuration.
- Keep the History severity selector as an exact-match filter for stored
  entries. Add **Debug** to the selector and the corresponding log API.
  Changing the Log Level affects future entries. Retention determines when
  stored entries are deleted.

| Selected level | Severities recorded |
| --- | --- |
| Error | Error |
| Warning | Error, Warning |
| Info | Error, Warning, Info |
| Debug | Error, Warning, Info, Debug |

## Log retention

Use each entry's stored UTC timestamp to determine its age. An entry
expires when its age reaches the configured number of 24-hour days. Apply
the policy to every severity, including entries created before the upgrade.
At the default, upgrading deletes existing entries aged 30 days or more.

Delete expired entries at startup, hourly during operation, and when an
administrator shortens the retention period. Use the current setting at
each cleanup. Lengthening the retention period keeps remaining entries
eligible for the longer window. Only **History → Logs** entries are subject
to this policy.

## Debug events

Record one entry per applicable event below. Use an opaque identifier to
pair the events for one intentional hover or one player opening. Include
the affected video's VDL ID. Follow the existing log access rules and
sanitization requirements. Store event facts and elapsed times without raw
URLs, credentials, filesystem paths, or media payloads.

| Event | Record when |
| --- | --- |
| Preview sequence generated | VDL successfully generates and makes a new preview sequence available. Include queue wait and computation time in one entry. |
| Thumbnail generated | VDL successfully generates and makes a new thumbnail available. Include queue wait and computation time in one entry. |
| Hover requested preview | The existing intentional-hover delay elapses and VDL requests the sequence for that hover. |
| Preview ready to play | The browser first indicates that the selected sequence has enough data to start playback for that hover. This also applies when the browser uses cached bytes. |
| Preview fully transmitted | VDL finishes sending responses whose bodies together cover every byte of the selected sequence for that hover. |
| Video clicked | A user activates a VDL video play action that opens the built-in player or a new tab. |
| Video delivery started | VDL starts sending the first nonempty video response body for that player opening. |

### Generation timings

- Report **queue wait** and **computation time** separately in milliseconds.
  Measure queue wait from original queue admission to the first attempt,
  plus time spent queued for retries, including retry backoff. Preserve
  accumulated queue wait when an intentional hover promotes a sequence
  that a thumbnail request already queued.
- Measure computation time with a monotonic clock around generation in the
  successful attempt. Include work performed by the generator. Exclude
  queue wait, previous attempts, and subsequent publication work. Write
  the timing entry once the generated result becomes available.
- Cache reuse, duplicate queue entries, and failed attempts produce no
  successful generation timing entry. Existing publication and terminal
  outcome events remain subject to the selected Log Level.

### Hover and playback delivery

- Count only completed response bodies toward full preview transmission.
  Combine overlapping or disjoint byte ranges from the same hover and the
  same selected sequence. Emit the event once when those ranges cover the
  whole sequence. Partial transfers, interrupted responses, and a hover
  served entirely from browser cache produce no full-transmission entry.
  Use server-side response completion as the measurement boundary.
- Keep the browser's normal fetching behavior. Allow an early hover exit
  to leave only the events that occurred. If the preview finishes
  transmission before the browser reports playback readiness, record each
  event at its own boundary.
- Record one video delivery start per player opening. Seeking, buffering,
  and later range requests produce no additional delivery-start message.
  A click served entirely from cache produces the click entry alone.
  Downloads, prefetches, and automatic playback transitions do not count
  as clicks or start a click-linked delivery record.
- Keep media requests and diagnostics subject to existing authentication
  and media visibility checks. A failed diagnostics write must allow
  preview and playback to continue through their existing paths.

## Acceptance criteria

| ID | Required result and verification |
| --- | --- |
| AC-01 | Open Settings as an administrator on both a fresh installation and an upgraded database. Verify the dedicated **Logging** section and defaults of Info and 30 days. Open Settings as a member and verify the section is absent from navigation and search and the settings values are absent from authorized preference responses. Submit a direct member write with a logging setting and another preference and verify neither changes. |
| AC-02 | Save each level and generate one event of each severity after the save. Verify the recorded set matches the threshold table immediately. Reload and restart and verify the saved settings still apply. Submit invalid levels and retention values, including zero, a negative number, and a fraction. Verify the saved values remain in effect. |
| AC-03 | Store entries at all four levels, then change the threshold to Error. Verify the existing entries remain available in History until expiry and the **Debug** filter displays only Debug entries. Verify ordinary download-attempt history remains available. |
| AC-04 | Seed entries of all severities before, at, and after the expiry boundary, including entries created before the upgrade. Verify startup, the hourly cleanup, and a save with a shorter retention period each delete exactly the expired entries. Verify a longer period protects remaining entries within the new window. Verify retention leaves download-attempt history intact. |
| AC-05 | Control queue delay, retry backoff, computation, and publication separately. Generate a sequence and a thumbnail and verify one saved Debug timing entry per successful result with both durations. Promote a preview queued from a thumbnail request and verify its original queue wait is included. Repeat with a cache hit, duplicate queue entry, and terminal failure and verify none creates a successful generation timing entry. |
| AC-06 | Trigger an intentional hover and start playback before the final byte range completes. Verify the request, ready-to-play, and full-transmission entries each appear once with the same hover identifier. Repeat with overlapping ranges, early pointer exit, an interrupted response, and an entirely cached preview. Verify full transmission requires completed server responses that cover the entire sequence and that a cached preview can still log readiness. |
| AC-07 | Click a video in each playback mode and delay the first body bytes. Verify one click entry appears and the delivery-start entry appears only once bytes begin. Seek or issue additional range requests and verify the count stays at one. Use an entirely cached playback and verify only the click entry. Verify a download and an automatic playback transition do not create click-linked records. |
| AC-08 | Set the level to Info and repeat the generation, hover, and playback scenarios. Verify all new Debug entries are suppressed and normal media behavior continues. Force a diagnostic write failure at Debug and verify the corresponding preview or playback still works. Verify member log reads and unauthorized media actions remain subject to the existing access rules. |
