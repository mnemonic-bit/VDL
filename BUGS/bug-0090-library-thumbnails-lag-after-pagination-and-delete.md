## 90. Library thumbnails lag after pagination and Delete

**Severity:** Medium

**Status:** Fixed locally in version `0.69.8`. The original report
reproduced both delays on commit `67f3c77` (version `0.69.0`).

### Actual behavior

After selecting **Next page** in the Library, the next set of video cards
appears while their static thumbnails are still missing. The user reports a
longer delay when deleting a video. The cards and thumbnails have separate
delivery paths, so a responsive list can coexist with delayed images.

### Reproduction

1. **Pagination with a cache miss.** Seed 11 playable video cards with the
   default 10-item page size. Leave the second page's thumbnail uncached.
   Hold an unrelated hover-preview montage inside the asset worker's
   generation callback. Click **Next page** and let the new page's asset
   demand request finish. The card appears with **Preparing preview**, and
   its image has no `src`. Release the montage. The worker generates the
   thumbnail next, and the browser displays it without a reload.
2. **Deletion with a cache hit.** Seed 12 playable videos with cached
   thumbnails. Disable Chromium's HTTP cache to force a server request.
   Select **Delete** on the newest video. Pause server-side removal at the
   `anchor_created` checkpoint, while removal owns the asset publication
   lock. Open the next page and bring the oldest video into the viewport.
   The Library request returns HTTP 200 and the card renders while its
   thumbnail request waits. A direct request for the same cached thumbnail
   also waits. Release removal. The cached thumbnail returns HTTP 200 and
   displays on the card.

### Findings before the fix

- **Uncached thumbnails wait for the shared generation worker.** Flask serves
  requests on multiple threads. Asset generation uses one dedicated worker
  thread by design. A new page promotes its thumbnails for the next
  dispatch, subject to the fairness rule. Work already running holds the
  generation slot until it completes, and the montage encoder subprocess
  alone has a 180-second timeout. The browser assigns a thumbnail URL once
  readiness reaches `ready`. [Flask server](../vdl.py#L11764) ·
  [Generation policy](../FEATURES/feature-0044-queue-thumbnail-and-hover-preview-generation.md#priority-and-fairness) ·
  [Dispatch](../asset_generation.py#L408) · [Worker](../asset_generation.py#L686) ·
  [Encoder](../vdl.py#L8100) · [Thumbnail rendering](../static/app.js#L234)

- **Deletion can delay delivery of thumbnails already cached on disk.**
  `_execute_removal_mutation` and `_recover_removal_operation` hold the shared
  `AssetQueue.publication_lock` across artifact discovery, file operations,
  and directory synchronization. `_stream_cached_asset` acquires that same
  lock before opening a cached thumbnail, even for a different video.
  The Library response reads asset readiness without that lock. Directory
  scans and filesystem synchronization run within the locked sections.
  Their contribution to the reported deployment's delay remains unmeasured.
  [Removal admission](../vdl.py#L2820) · [Artifact discovery](../vdl.py#L2518) ·
  [Removal and cleanup](../vdl.py#L2686) · [Cached delivery](../vdl.py#L11135) ·
  [Library readiness](../asset_generation.py#L288)

- **A slow demand request can delay the next page's demand update.** The
  browser coalesces changes for 150 ms and allows one
  `POST /api/assets/demand` in flight per tab. A newer page's demand waits
  for the earlier request to settle. The server calls `AssetQueue.register`
  while building that response, which also takes the publication lock.
  The cold-cache reproduction persisted after the new demand had settled.
  [Browser demand](../static/app.js#L279) ·
  [Demand endpoint](../vdl.py#L11121) · [Registration](../asset_generation.py#L198)

### Expected behavior and acceptance criteria

- **AC-1** Pause deletion of one video at `anchor_created` and request a
  different video's cached thumbnail. Verify that the thumbnail response
  completes while the deletion remains paused. Verify that deletion still
  removes its own cached files and that an in-flight generation task cannot
  recreate them.
- **AC-2** Start a slow background montage, then page to a video with an
  uncached thumbnail. Verify that the visible thumbnail can be generated and
  displayed without waiting for the full duration of the unrelated montage.
  Verify that asset generation stays within the chosen concurrency limit and
  that background work continues to make progress.

### Fix

- Open an authorized cached thumbnail while another video's removal holds
  the asset publication lock. Validate the pinned file and its source
  against the current download record. Preserve the thumbnail's HTTP cache
  validators and byte-range handling. Keep registration and preview leases
  serialized with publication.
- Allow a second worker to claim visible thumbnails while the general worker
  runs a montage. Keep the second worker idle during unattended backfill.
  Keep the eight-task background fairness rule on the general worker.
  Preserve source validation and ownership checks at publication.

### Verification before the fix

- `passed` — A temporary Chromium and Flask timing probe reproduced both
  waits. In the browser run, the new page's card appeared at 345 ms and its
  image at 1,771 ms after the page action. During the removal test, the
  unrelated cached image stayed blank and the direct thumbnail request
  took 1,706 ms, completing after release. The holds were test inputs.
  These timings describe the fixture.
- `passed` — The existing scheduler test
  `test_blocked_generation_serialization_deletion_and_next_priority` confirmed
  single-task generation and visible-thumbnail priority at the next dispatch.
  The existing pagination, asset-demand, and deletion-feedback Chromium
  suites passed all 43 tests. The browser runner logged one asset-demand HTTP
  500 around a fixture reset. The timing probe reproduced both waits without
  an HTTP 500. [Scheduler test](../tests/test_asset_queue.py#L370)
- `not_run` — Timing on the user's deployment. The cache state, asset worker
  activity, storage latency, and request timing relative to the Delete
  response remain unknown. Compare the card render, asset demand response,
  thumbnail request start and time to first byte, and Delete response in a
  trace to identify which wait dominates there.

### Fix verification

- `passed` — Both regressions in `library-thumbnails.spec.cjs` failed on
  baseline `226bb8d` at the image decode assertion and passed with the fix
  in Chromium and Firefox. The cached image decoded while Delete was paused.
  The uncached image decoded while the background montage was paused.
- `passed` — The Python removal regression received the unrelated cached
  JPEG while Delete was paused. It verified that Delete removed its own
  thumbnail and that a paused generation task could not republish after
  deletion. The scheduler regression observed two concurrent tasks, both
  visible thumbnails publishing during the montage, and background work
  resuming after the montage.
- `passed` — The final focused asset selection passed 14 tests each in
  Chromium and Firefox. The real-media and Podman preview-recovery and
  smoke checks passed.
- `passed` — `./tests/run-all.sh --unit` ran 995 tests on Python 3.12,
  with 9 media-tier skips and 93.1% `vdl.py` line coverage against the
  90% minimum. The separate media tier passed all 9 tests.

Related reports cover [startup reconciliation delays](bug-0067-container-startup-delays-previews-and-logs-sqlite-warnings.md)
and [the deleted card's pending presentation](bug-0088-video-cards-stay-visible-while-delete-waits.md).
