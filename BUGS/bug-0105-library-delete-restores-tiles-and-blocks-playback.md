## 105. Library Delete restores videos and blocks unrelated playback

**Severity:** High. A slow Delete can block playback of any other Library
video and leave later Delete requests vulnerable to a server restart.

**Status:** Fixed locally in VDL `1.2.3`. Originally reproduced on
2026-11-29 with VDL `1.0.9`
(commit `85d1e7b`), Python 3.12.14, and Chromium against the threaded Flask
browser fixture on Linux. The reporter's deployed revision and the cause of
the original 1–3 minute delay are unconfirmed.

### Reported behavior

The reporter chose **Delete** from the three-dot menu on three Library tiles.
Each tile disappeared immediately. The tiles later returned with the message
“Removal not confirmed. Check its status before recovering the original
removal.” and the **Check removal** and **Recover removal** buttons. The
reporter could start another video only after the tiles and controls
disappeared again, about 1–3 minutes later. The reporter took no recovery
action.

### Controlled browser reproduction

Use the repository's [Playwright fixture](../tests/browser/fixture_app.py#L35)
and [browser helpers](../tests/browser/support.cjs). Run the steps in a
temporary Playwright spec with `python3 tests/browser/run.py <spec-file>`.
Leave Server-Sent Events enabled and use the real removal and media routes.

1. Seed three finished download entries with different filenames. Seed a
   fourth finished download entry named `neighbor.webm` with
   `media_fixture: 'fit-16-9'`. Install the Playwright page clock, open
   the Library, and wait for the `entry_removal` client capability.
2. Arm
   `POST /__test__/asset-hold/removal` for the first Delete target. Choose
   **Delete** from its three-dot menu and wait for the hold to report
   `active: true` at `anchor_created`.
3. Choose **Delete** on the remaining two targets. Check that the browser
   sends three POSTs and immediately hides all three tiles. Refresh the
   Library collection while the first Delete remains held. Verify that none
   of the POSTs has returned and all three tiles are still hidden.
4. Advance the page clock by 5.1 seconds and check that all three tiles
   remain hidden. Advance it by 26 more seconds. Verify that each tile
   returns with the exact quoted message and both recovery buttons. The
   clock advances the browser timeout while the server hold stays active.
5. Click **Play** on `neighbor.webm`. Verify that the player opens and
   requests `GET /api/file/neighbor` with `Range: bytes=0-`. Observe the
   request and `#playerVideo` while the deletion hold is still active.
6. Release the hold through `DELETE /__test__/asset-hold/removal`. Verify
   that the media request returns HTTP 206 and the video clock advances.
   Verify that all Delete requests return HTTP 200 and that the tiles and
   recovery controls disappear without clicking either button.

| Scenario | Result against expected behavior | Observed |
| --- | --- | --- |
| Three Deletes, first held, two runs | `failed` | All three tiles returned. The player opened, but its range request had no response and the video stayed at `readyState = 0` during the hold. After release, playback advanced and all three removals completed. |
| One Delete held | `failed` | The single tile returned with both controls. The unrelated video waited for the hold to release. Additional Delete requests are unnecessary to reproduce either symptom. |
| One Delete held, Play before the deadline | `failed` | The tile stayed hidden and the recovery controls were absent. The media request still waited for Delete. |
| Three Deletes, no hold | `passed` | Delete responses took 280–447 ms on the small fixtures. The tiles stayed hidden through the browser timeout. The unrelated video clock advanced 196 ms after the playback attempt began. |

The held runs used a 750 ms observation window after the media request and
confirmed the hold was still active at the end of that window. The fixture
injects the server delay and the browser clock accelerates the detection
threshold. Neither measures the duration of a Delete on the reported server.

### Restart reproduction

A loopback HTTP probe used the same fixture in a separate Flask process and
a temporary SQLite database and media directory. It authenticated as the
fixture administrator and seeded two finished download entries with local
MP4 files. Each Delete POST used scope `entry-and-files`, the target's
current `removal_revision`, and a fresh mutation ID. The probe held Delete
for `held` at `anchor_created`, sent Delete for `waiting`, and used a Flask
request-arrival hook to confirm that the second POST reached the server. It
queried `removal_operations` and `downloads` while both requests remained
open, sent `SIGKILL`, and started a new process with the same database
and media directory.

| Observation | Result | Evidence |
| --- | --- | --- |
| Restart finishes the journaled Delete | `passed` | Before the crash, `held` had a `prepared` journal record. After restart it was `cleaned`, and the download entry and MP4 were gone. |
| Restart retains the second Delete | `failed` | Before the crash, `waiting` had no journal record. Both HTTP connections closed without responses. After restart, `waiting` remained in SQLite and the fresh Library response, and its MP4 still existed. |

### Cause

- **Delete admission and cleanup share a process-wide lock.** The browser
  dispatches mutation requests by target and domain, so distinct Library
  Deletes leave the client independently. On the server,
  `_admit_removal_mutation` takes `_file_operation_lock` before inventory and
  journal insertion and keeps it while `_prepare_removal_operation` calls
  `_recover_removal_operation`. That call keeps the same reentrant lock
  across anchoring, retirement, database publication, and cleanup. The
  Library POST returns after this work. Later requests can wait before they
  can write a journal record, so startup recovery can only resume the ones
  already recorded. [Client queue key](../static/mutations.js#L49)
  [Delete admission](../vdl.py#L3073)
  [Journal and preparation](../vdl.py#L3175)
  [Removal execution](../vdl.py#L2883)
  [Startup recovery](../vdl.py#L3009)
- **The client restores the tile when its 30-second confirmation deadline
  expires.** `hidesLibraryRemoval` hides the tile during `queued` and
  `sending`. The timer moves a pending mutation to `unconfirmed`, restoring
  the tile and its recovery controls. The automatic receipt read also takes
  `_file_operation_lock` before looking up the journal. Both the original
  response and receipt lookup can wait behind the same Delete. When the
  original response or receipt establishes completion, the client retires
  the tile. The current behavior follows Feature 0060's unknown-outcome
  contract. A durable server acceptance needs a different Library
  presentation from an unresolved request.
  [Confirmation timer](../static/mutations.js#L471)
  [Library removal presentation](../static/app.js#L3493)
  [Receipt lookup](../vdl.py#L11324)
  [Feature 0060](../FEATURES/feature-0060-immediate-feedback-and-safe-entry-removal.md#adapter-and-recovery-contract)
- **Ordinary playback waits on the same lock.** `stream_file` acquires
  `_file_operation_lock` before resolving the authorized download entry,
  validating its stored path, and opening its media response. The Play
  action opened the player and sent the pending range request while the
  recovery controls were visible. Bug 0100 shortened the
  hold on the asset publication lock used by cached previews. Ordinary
  playback uses the separate file-operation lock.
  [Playback launch](../static/app.js#L9079)
  [File delivery](../vdl.py#L11598)
  [Bug 0100](bug-0100-new-download-thumbnails-and-hover-replay-stall.md#fix)
- **Direct Delete latency depends on file size and storage.** Inventory
  captures a SHA-256 digest of each regular artifact. Identity checks
  recompute it during anchoring, retirement, and cleanup. A clean removal
  of one regular source with no sidecars performs seven full-file hash
  passes through its source, anchor, and retired names. Directory
  synchronization after link, retirement, and unlink adds storage latency.
  Concurrent Deletes can accumulate the wait from earlier files. The
  storage operation or file size responsible for the reported duration
  remains unconfirmed.
  [File hashing](../vdl.py#L1942)
  [Directory synchronization](../vdl.py#L1986)
  [Removal identity checks](../vdl.py#L2711)
  [Cleanup](../vdl.py#L2861)


### Direct Delete timing

A temporary Python probe used the authenticated Flask test client to call
the real `POST /api/remove/<id>` route. It used sparse files on local
temporary storage, with no sidecars, and timed the existing
`_rename_identity` calls. Each size used three fresh download entries.
All nine requests returned HTTP 200 and removed their files.

| File size | Median POST duration | Median time in identity hashing | Full-file hash passes per Delete |
| --- | ---: | ---: | ---: |
| 1 MiB | 0.345 s | 0.019 s | 7 |
| 128 MiB | 2.697 s | 2.236 s | 7 |
| 512 MiB | 9.448 s | 8.510 s | 7 |

The probe isolates file-size work on the synchronous path. Sparse files,
local storage, and concurrent test activity limit how these timings
translate to the reported deployment. The result establishes seven reads
through the logical length of the source for this removal path.

### Repair direction

Persist the authorized Delete and its Library exclusion in one short
transaction before acknowledging the request. Let a restartable worker
inventory and retire the accepted target's artifacts. Use the existing
journal and identity checks to preserve safe retirement and cleanup.
Keep long filesystem work outside the lock required to open other videos
or accept other Deletes. Treat durable acceptance and physical cleanup as
separate protocol outcomes so a cleanup delay cannot restore an accepted
tile.

### Resolution

Feature 0073 moved removal into the command dispatcher and separated media
reads from the old file-operation lock. Library Delete now also commits a
durable visibility fence with the removal operation. After admission, the
Library omits the download entry and new playback opens return HTTP 404.
Workers use the stored journal to finish retirement and cleanup after restart.
An authorized acceptance response or mutation receipt keeps the target hidden
through stale client reads. Physical cleanup retains a separate operation
status.

The worker hashes and validates the accepted file identities before
retirement. Admission captures filesystem metadata for the target's
candidate artifacts so a queued or restarted worker can recognize a
replacement at the original path.

Synchronous compatibility remains available. Three local synchronous
Deletes for a 512 MiB sparse file with thumbnail and montage sidecars
returned HTTP 200 and removed all three artifacts. On local overlay
storage, the median response took 13.770 seconds, including 13.163 seconds
for identity hashing and 0.135 seconds for directory synchronization.
Median admission-to-worker time was 0.109 seconds. The dispatcher recorded
zero resource wait in those runs.

### Acceptance criteria

The 1-second budgets below are proposed local regression thresholds.

- **AC-1 — Immediate, persistent Library removal.** Choose **Delete** on
  three eligible Library tiles while cleanup of the first is held. Verify
  immediate removal from the visible Library. After durable acceptance,
  keep all three tiles absent through elapsed confirmation deadlines,
  collection refreshes, stale responses, page reloads, and server restart.
  Verify that ordinary cleanup shows no removal status, **Check removal**,
  or **Recover removal** controls. Kill the server after all three
  acceptances and before cleanup completes. Verify that the restarted
  server finishes all three removals without client replay. Repeat with
  the server's acceptance response dropped after commit. Verify that the
  initiating tab reconciles the accepted Delete without restoring the
  tile or prompting for recovery.
- **AC-2 — Prompt acceptance and direct removal.** Measure each Delete
  during an idle run and while another Delete is held in file retirement or
  cleanup. Verify that durable acceptance returns while that hold is still
  active and within a 1-second budget against the local fixture. If
  synchronous direct removal remains supported, benchmark a representative
  large file with its sidecars on supported storage. Verify that direct
  removal stays below the client confirmation deadline under that workload
  and record the time spent waiting for locks, hashing, and syncing.
- **AC-3 — Unrelated playback during Delete.** Play an unrelated real video
  while the removal hold is active. Verify an HTTP 206 response and an
  advancing media clock before releasing the hold. Use a 1-second
  click-to-playing budget in the local browser fixture and check that media
  from the deletion target cannot be newly opened after durable acceptance.
- **AC-4 — Preserve safe removal.** Replay the same mutation ID around
  restart and verify that it refers to the same operation. Cover denied or
  stale requests, authorization changes, and a replacement file at the
  original path. Verify that VDL preserves unrelated files and attempt
  History, and that a cleanup failure leaves a diagnosable durable record
  without restoring a tile whose Delete was accepted.
  [Existing removal regressions](../tests/test_entry_removal.py)

### Fix verification

- `passed` — A loopback HTTP run accepted three Library Deletes in 5–19 ms
  each on the local tmpfs fixture. The first operation was held during
  anchoring. The other two remained at the admission checkpoint. A real
  `SIGKILL` left all three files in place. The replacement process cleaned
  all three operations before any replay. Replaying each mutation returned
  the original receipt.
- `passed` — The 30-case Chromium removal spec covered hidden tiles through
  deadlines, stale reads, and reload, a dropped acceptance response, and
  unrelated range playback within one second while cleanup was held.
  [Browser regressions](../tests/browser/entry-removal-feedback.spec.cjs)
- `passed` — Six new Python regressions covered restart before dispatch,
  replacement files, a pending rename, shared media, cleanup failure,
  and authorization changes.
  [Removal tests](../tests/test_entry_removal.py) ·
  [Authorization tests](../tests/test_entry_removal_security.py)
- `passed` — The focused Python and Node selection ran 723 Python tests
  and 363 Node tests. The wider Chromium selection ran 332 cases, and the
  real-media selection ran 10 tests.
- `passed` — `./tests/run-all.sh --unit` ran 1,072 tests with 10 skips on
  Python 3.12.14. Line coverage for `vdl.py` was 92.4%.

### Baseline regression checks

- `passed` — `python3 tests/run-area.py entry-removal playback` ran 118
  Python tests and 24 Node tests. The Python selection covers restart
  recovery after the journal is written, including each filesystem and
  publication boundary.
- `passed` — The focused Chromium selection in
  `entry-removal-feedback.spec.cjs` and `library-thumbnails.spec.cjs` ran
  four existing cases. They cover immediate hiding through a stale
  collection, hiding after five seconds, deliberate replay of an
  unresolved removal, and cached thumbnail delivery during a held Delete.
  [Entry removal browser coverage](../tests/browser/entry-removal-feedback.spec.cjs)
  [Cached thumbnail browser coverage](../tests/browser/library-thumbnails.spec.cjs)
