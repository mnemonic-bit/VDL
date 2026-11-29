# Generate preview sequences from browser demand

**Source:** User request and design discussion on preview queue admission, versioning, and History logs  
**Status:** Implemented  
**Related:** [Feature 0048, Upgrade preview caches gradually and add persistent system logs](feature-0048-upgrade-preview-caches-gradually-and-add-system-logs.md) and [Feature 0073, Isolate server work from request handling](feature-0073-isolate-server-work-from-request-handling.md)

## Goal

Generate hover preview sequences for videos the browser requests. Use thumbnail
fetches to prepare likely previews and give direct preview requests priority.
Reuse a valid sequence for the same video source and recipe. Make each History
entry describe work that actually reached an outcome.

A **thumbnail** is the static preview image. A **preview sequence** is the
generated video played on hover. The **current recipe** is the application’s
preview sequence algorithm and its version. Before this change, startup
reconciliation could queue sequences and the completion of a cache upgrade
pass produced a log entry with cumulative totals. Browser demand now controls
sequence admission, and system logs record individual outcomes.

## Queue admission and dispatch

| Priority | Trigger | Admission rule |
| --- | --- | --- |
| 1 | Intentional hover or a direct request for the current preview sequence | If generation is needed, put an entry at the front of the queue. The most recent direct request runs next among eligible waiting jobs. |
| 2 | An authorized thumbnail fetch for a video with no usable sequence | Queue generation behind direct requests and ahead of thumbnail-triggered work that has a usable older sequence. |
| 3 | An authorized thumbnail fetch for a video with a usable sequence from an older recipe | Queue a replacement and keep serving the older sequence. |

- Check preview availability on an authorized thumbnail fetch that reaches
  the server, including when the thumbnail is already generated. Return the
  thumbnail through the existing response path while the worker handles the
  sequence. A browser cache hit can bypass the server. Intentional hover and
  direct sequence requests work independently of thumbnail traffic.
- Use admission only for videos the requester can access and that are
  eligible for sequence generation. A valid current sequence satisfies any
  trigger immediately. A Library listing, card visibility update by itself,
  media publication, first launch, and a recipe upgrade create no speculative
  sequence jobs. Keep static thumbnail generation and delivery available
  through their existing entry points.
- Append thumbnail-triggered jobs in admission order within their priority
  group. Repeated thumbnail fetches for the same work leave its position alone.
  Reconciliation requests and reads tied to an already selected sequence,
  such as range reads and lease renewals, leave queue priority alone.
- On a fresh direct request, add a front entry without searching, removing,
  or reordering existing entries. Temporary duplicate queue entries are
  allowed. At dispatch, use the indexed job and video records to claim work
  atomically for the same video, source identity, and target recipe. Discard
  an entry if a newer entry already handled the work or if the work is no
  longer needed. A discarded duplicate consumes no attempt and emits no
  outcome log. The same work has one retry budget regardless of how many
  entries reference it.
- Run at most one preview sequence encode at a time. While eligible jobs
  are waiting, start the next one as soon as the worker is free. New demand
  changes the next dispatch and leaves the active encode running. A job
  waiting for retry backoff leaves the worker free to run other eligible jobs.
- Commit accepted work to SQLite before acknowledging it. Leaving a card
  or closing a tab affects playback only. Accepted work survives restarts.
  On startup with a newer recipe, retarget unfinished jobs to the current
  recipe and preserve their relative scheduling order. Recheck whether the
  work is still needed before encoding. Startup work for preview sequences
  is bounded by accepted jobs. Per-request admission and dispatch use
  indexed lookups for the affected video and jobs.

## Per-video state and cache validity

Add `preview_state` and nullable `preview_version` to the video’s database row
through the migration in `init_db`. The fields describe different parts of the
same lifecycle.

| `preview_state` | Meaning |
| --- | --- |
| `pending` | No preview job is active and no verified preview is recorded for the source. Demand may queue work. |
| `queued` | A request was accepted and is waiting for dispatch or retry. |
| `generating` | The worker owns an attempt. |
| `ready` | A verified sequence has been published. Compare its version with the current recipe to determine whether demand should queue a replacement. |
| `unavailable` | The last request could not produce a sequence, for example because the source was missing or the recipe found zero usable excerpts. |
| `failed` | Generation exhausted the retry budget for the source and attempted recipe. |

- Record the version of the last successfully published or adopted sequence
  verified for the current source in `preview_version`. Use null if there is
  no such sequence. Keep the old version while a replacement is queued,
  generating, or unusable if the old sequence can still play.
- Keep the attempted recipe version, source identity, attempt count,
  retry deadline, and outcome reason in job or asset records. An outcome
  for one recipe version leaves the next recipe eligible on demand. Use
  existing source identity and publication checks before claiming work and
  again before publishing the output. If the source changes during an
  encode, finish the attempt and discard its obsolete output.
- If a sequence file is missing, invalidate its recorded availability and
  repair it on the next qualifying demand. If the source is replaced,
  revoke availability of the old sequence and let demand queue work for
  the replacement. If a queued source is missing or becomes ineligible,
  finish the job with the actual reason. A later request can queue work once
  the source becomes eligible again.
- Allow at most three total attempts for transient generation failures,
  including the first attempt, using retry backoff. Classify zero usable
  excerpts as `unavailable` immediately. Repeated requests for the same
  source and recipe respect an existing zero-excerpt or exhausted-retry
  outcome. Source replacement or a newer recipe makes the next qualifying
  request eligible again.
- Reuse verified existing sequences when adding the columns. Adopt the
  version from existing cache metadata and validate its association with
  the current source. Migration may adopt lazily on access. Leave the
  version unset when provenance cannot be established. Carry forward
  unfinished demand if existing records establish that it was accepted
  from a qualifying request. Existing automatic backfill records without
  that evidence become eligible on the next qualifying request. Adoption
  and migration start zero new encodes on their own.
- Commit job ownership, per-video state, publication metadata, and outcome
  reporting at the applicable transaction boundaries. Restart recovery
  must recognize a committed publication or terminal outcome before
  scheduling another attempt.

## Playback and waiting feedback

- If a usable sequence for the same source exists, play it promptly. If its
  recipe is older, queue the replacement on demand. Keep an active hover
  pinned to the older sequence through its existing delivery lease.
  A subsequent hover plays the replacement once published. A failed
  replacement leaves a verified older sequence playable.
- If no sequence can play, keep the thumbnail or its existing placeholder
  visible. Center the tag-saving spinner on the image over a translucent
  gray background, using the existing theme and motion conventions. Show
  the spinner from the intentional hover request through queueing,
  generation, and any scheduled retry. Expose the waiting state to assistive
  technology without adding a focus stop. [Tag-saving spinner](../static/app.js#L2717)
- Start playback when the sequence becomes ready if the pointer is still
  intentionally hovering over the card. Clear the spinner when playback
  starts, when hover ends, or when the request resolves to a terminal
  outcome. Leave the static image in place on a terminal outcome. Reconcile
  readiness through the existing asset update path so the card can start
  playback without a page reload.

## History and status

- Write one system log entry per successful publication or terminal job
  outcome. Include the target recipe version and a reason for an
  unsuccessful outcome, such as a missing source, zero usable excerpts,
  or exhausted retries. An old queue entry reaching dispatch, a repeated
  request for a known outcome, or reuse of a current sequence produces no
  new outcome entry.
- Retire the cache upgrade pass completion report for new preview work.
  Preserve existing system log entries for historical inspection.
- Use the status line above History → Logs to show current waiting and
  generating counts. Count distinct valid jobs so promotion duplicates
  cannot inflate the workload. Count jobs waiting on retry as waiting.
  The status line reports the current workload and individual log entries
  report outcomes.

## Acceptance criteria

| ID | Required result and verification |
| --- | --- |
| AC-01 | Start or upgrade VDL with a large Library containing current, outdated, and missing sequences and an empty accepted queue. Open a listing without fetching thumbnails or hovering. Verify zero new sequence jobs or encodes and no Library-wide sequence discovery pass. |
| AC-02 | Fetch thumbnails for a card with an older usable sequence, a card without one, and a card with a valid current sequence. Verify the image responses, dispatch the job without a usable sequence before the stale job, and verify zero jobs for the current sequence. Repeat a thumbnail request and verify it keeps its job’s position. |
| AC-03 | Hold one encode open and place two thumbnail-triggered jobs in the queue. Directly request the job at the back. Verify the active encode finishes, the promoted job runs next, and its earlier entry reaches dispatch without a second encode, retry budget, or outcome log. Repeat the promotion from multiple tabs. |
| AC-04 | Restart with accepted jobs waiting and one interrupted. Verify unfinished work resumes. Restart with a newer recipe and verify unfinished jobs retain their order, target the new recipe, and do not pull in unrelated videos. Start from an older database and verify verified caches are reusable without a startup encode. |
| AC-05 | Change the underlying video during an encode, delete a cached sequence, and make a queued source temporarily unavailable. Verify obsolete output never publishes, the next qualifying request repairs the missing sequence, and a restored source can be queued again. Confirm the recorded version only describes a verified playable sequence. |
| AC-06 | Force transient failures and a zero-excerpt result. Verify three total attempts with backoff for the transient failure, one attempt for zero excerpts, and no repeated encode on ordinary hover for either terminal outcome. Verify the next recipe can be attempted on demand. |
| AC-07 | Hover a card without a ready sequence. Verify the centered spinner, translucent gray background, and automatic playback during continued hover. Move away and verify the spinner clears while accepted work continues. Verify terminal outcomes clear the spinner, and an older playable sequence starts promptly and stays pinned during replacement. |
| AC-08 | Reopen History after a publication, terminal outcome, promotion duplicate, and normal restart. Verify the log contains one entry for each actual job outcome, retains earlier historical entries, and adds no periodic pass report. Verify the live status line counts distinct waiting or generating jobs. |

**Verification:** `passed` for focused Python and Node checks, selected Chromium
checks with isolated timing reruns, real-media tests, and Linux amd64 container
checks. The Python 3.12 unit gate passed with 93.1% line coverage in `vdl.py`.
