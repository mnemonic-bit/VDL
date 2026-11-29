# Isolate server work from request handling

**Source:** User request for a more responsive server and independent execution
of filesystem workloads  
**Status:** Proposed  
**Baseline:** VDL `0.72.1`, commit `d165712`  
**Related:** [Bug 0094](../BUGS/bug-0094-library-hover-previews-stall-before-playback.md),
[Bug 0090](../BUGS/bug-0090-library-thumbnails-lag-after-pagination-and-delete.md),
and [Immediate-feedback architecture](../ARCHITECTURE/immediate-feedback-for-server-backed-interactions.md)

## Goal

Keep cached media, reads, and command acceptance responsive while an
unrelated filesystem operation, remote probe, or media processing job is in
progress. When a request initiates a workload, a worker thread must execute
the workload. The request thread may authenticate, validate input, commit
acceptance in SQLite, and handle the HTTP transport. SQLite writes may
serialize. Operations that share a file, destination, or state transition
must coordinate around that dependency.

Bug 0094 reproduced the effect of a shared lock. A cached preview started in
roughly 0.3 seconds with the system idle. It took about 10.7 seconds when the
fixture held Delete on another video for 10 seconds. VDL already runs FFmpeg
on a worker. Cached preview delivery and Delete both acquire
`AssetQueue.publication_lock`, and Delete holds it across filesystem work.
In addition, Rename, Delete, upload processing, Retry cleanup, and URL
probing currently execute workload steps inside request handlers.
[Preview delivery](../vdl.py#L11421) · [Removal recovery](../vdl.py#L2765)
· [Upload transfer](../vdl.py#L9170) · [URL probe](../vdl.py#L9312)
· [Download command dispatch](../vdl.py#L9429)

## Request and worker contracts

### Acceptance and outcomes

- A workload-initiating handler must check current authorization and input,
  then admit the operation in a short SQLite transaction. Durable admission
  must commit the operation identity, revision preconditions, and replay
  receipt together. A worker must be able to discover accepted durable work
  after a process restart even if the original wake signal was lost.
- An asynchronous acknowledgement must return `202 Accepted` with the
  operation identity and a way to check its status. Outcomes must distinguish
  accepted, running, succeeded, failed, cancelled, and interrupted work. Keep
  domain-specific status fields and existing receipt identities. Emit
  server-sent events (SSE) after committed transitions as reconciliation
  hints. An authorized status read must return the current recorded outcome
  without executing recovery or waiting for a worker.
- Replaying an accepted mutation must return the same operation identity and
  current outcome. A worker must claim each execution atomically. Recheck
  authorization, revision, and resource ownership before effects and wherever
  required before final publication. Reuse journaled recovery for owned
  artifacts. Preserve the existing interrupted-attempt contract for downloads
  whose worker disappears, and never guess whether ambiguous external work
  completed. Confine retries to phases that the operation can safely replay.
- Keep the single-process Flask and SQLite deployment. Extend the existing
  schedulers and journals where they own the lifecycle. Consolidate shared
  admission, dispatch, and status behavior for the queued commands. Keep
  domain-specific execution and recovery in the modules that own those
  resources. Worker execution must use explicit operation and actor identities
  without relying on Flask's request context.

### Scheduling and contention

- Use bounded worker capacity with independent scheduling for interactive
  commands and media reads, transfers, and background maintenance. Preserve
  download limits per server and the visible-thumbnail scheduling policy.
  Bulk filesystem work and maintenance must yield between targets, so they
  cannot consume all capacity for unrelated interactive work. Conflict
  eligibility must be decided before a job occupies an execution slot.
- Apply per-actor and process-wide admission limits. Define the limits,
  overload responses, and execution deadlines for each workload class before
  enabling it. Reject overload before committing acceptance. Accepted jobs
  remain observable and eligible for execution as capacity returns.
- Coordinate conflicting operations by the resource they share. Account for
  file aliases, the selected artifact version, and destination collisions,
  including cases where different download IDs reference the same file.
  Keep shared scheduler and publication metadata sections short. A process-wide
  lock must never cover a directory scan, subprocess, file transfer, file
  synchronization, or cleanup. Keep SQLite write transactions short and keep
  filesystem and network work outside `_db_lock` and write transactions.
- Publish file changes through the existing identity and recovery checks.
  A reader must resolve current authorization and pin an authorized artifact
  version before it starts streaming. Coordinate deletion, replacement, and
  retirement with that reader's identity or lease. Preserve conditional
  requests and byte ranges, and reject new reads after removal or
  authorization loss. Streaming a pinned handle must release coordination
  locks before transferring bytes. Preview readiness and leases must keep an
  active hover on its selected version across replacement.

### Endpoint behavior

| Request or command | Required behavior |
| --- | --- |
| New URL or companion download, Resume, Retry | Move scheduling handoff and Retry artifact cleanup out of the handler. Keep one accepted attempt for each command. Resume reuses partial data. Retry completes owned cleanup before a new attempt starts transferring. Preserve the companion response and browser-authenticated download lifetime rules. |
| Pause, Unpause, Stop | Keep signal delivery short and scoped to the current attempt. Unpause wakes the existing worker. Stop can remove queued work or wake a paused worker. Keep file cleanup with the worker that owns the work. |
| Rename, Delete, Clear Library | Admit durable work and let workers run the existing file journals. Clear Library runs only the targets captured at acceptance and records each result independently. Acknowledge acceptance separately from completion. Clear History can complete as a short SQLite mutation. |
| Mutation receipts and other status reads | Read authorized operation state. Schedule outstanding recovery through the dispatcher. Repeated status reads must not run recovery, launch duplicate workers, or queue behind an unrelated filesystem operation. |
| Upload and upload cancellation | Keep registration and byte transfer distinct. The request thread may receive body bytes and hand them off with bounded buffering and backpressure. A transfer worker owns staging writes. After durable staging, queue validation and publication and expose processing through the existing upload status. Preserve cancellation, declared-size checks, and temporary-file ownership. |
| URL probe | Queue remote yt-dlp extraction with a bounded deadline and expose title and formats when the job completes. Associate each probe with its URL draft so a late result cannot replace a newer draft. Keep ephemeral inputs in memory when persistence is unnecessary. Preserve the existing recovery rules for inputs that cannot be replayed after restart. |
| Cached preview, thumbnail, and full-video reads | Authorize and acquire the requested file through a read path that does not share execution capacity or long lock holds with filesystem mutations. Keep the native streaming and range response. Cache misses request background generation and return the applicable readiness or unavailable response promptly. |
| Asset demand, Library, catalog, and playback selection | Keep demand admission and snapshot reads bounded. Use stored readiness and eligibility snapshots to avoid per-request directory traversals or bulk registration. Reconcile stale observations on workers. Recheck current authorization and file identity when opening media. Preserve rotation consistency and playback session ordering. |
| Preferences, duplicates, scheduled maintenance, and SSE | Keep short SQLite mutations and event delivery in their existing roles. Queue directory preparation for Settings changes that require it before publishing those preferences. Preserve asynchronous duplicate scans, metadata backfill, ingest, and storage measurements. Ensure background activity does not hold up command acceptance or media delivery. |

## Client compatibility and rollout

Use capability negotiation for endpoints that gain an asynchronous outcome.
Update the bundled client to render accepted work as pending and reconcile
terminal results through authorized status reads and SSE. A lost response
can be checked using the existing receipt identity. Keep confirmed media
identity and collection state until a terminal result establishes a change.

Keep existing synchronous response shapes for clients that have not opted
into the new contract. A compatibility handler may await its own operation
within bounded compatibility capacity after dispatching it to a worker.
Apply overload handling before admission and keep state recoverable if an
accepted operation outlives the connection. Document the endpoint contracts
and their overload behavior. Any removal of compatibility requires a separate
breaking API decision.

1. Establish regression fixtures for Bug 0094 and measure acceptance, status,
   range response, and playback latency with a conflicting control and an
   unrelated operation held open.
2. Isolate cached media reads and asset readiness from long filesystem lock
   holds. Verify range correctness, authorization, leases, and file identity.
3. Introduce queued acceptance and execution for filesystem commands, then
   move download dispatch and receipt recovery to the worker path. Verify
   durability and compatibility before enabling each command.
4. Migrate upload processing, URL probing, Settings directory preparation,
   and repeated collection filesystem work. Verify bounded scheduling for
   interactive and background workloads together.

Record endpoint, operation identity, queue wait, execution time, and lock wait
in bounded diagnostics. Measure time to first byte on media requests. Keep
credentials, private paths, and raw source URLs out of diagnostics. Treat the
latency budgets below as proposed local fixture targets with seeded data and
an idle SQLite writer.

## Acceptance criteria

| ID | Required result and verification |
| --- | --- |
| AC-01 | In Chromium and Firefox, hold Delete on video A for 10 seconds at the Bug 0094 checkpoint. On video B, a cached hover montage must reach `playing` within 3 seconds and a cached preview range must begin within 1 second. Both must happen before releasing Delete. Repeat with a paused asset-publication step. |
| AC-02 | Hold a filesystem job after admission. While it remains paused, admit an unrelated Rename or Delete, then query both operation statuses and Current Downloads. Each response must arrive within 1 second in the local HTTP fixture, and the unrelated operation must be able to finish before the held job is released. Record thread identity at the HTTP and worker seams to verify the workload executes away from its request thread. |
| AC-03 | Race Rename, Delete, Retry, playback, and upload publication against operations on the same resource, including aliases and a destination collision. Verify the resulting bytes, revisions, and terminal outcomes. Verify a different video's read and command can progress during the race. |
| AC-04 | Drop an acknowledgement, replay its mutation ID, and restart the serving process at admission, claim, and publication checkpoints. Verify one operation and attempt identity, ownership-safe recovery or a truthful interrupted outcome, and no duplicate destructive effect. Verify status reads remain read-only throughout. |
| AC-05 | Hold a probe and stall upload finalization. Verify their asynchronous requests expose pending state, a newer URL draft ignores an older probe result, and cancellation prevents unpublished upload bytes from becoming visible. Verify an unrelated cached stream and metadata request remain responsive during both holds. |
| AC-06 | Saturate each workload class separately with paused fixture operations. Verify admission limits, bounded threads and buffering, and continued availability of status, cached reads, and unrelated interactive capacity. Release the holds and verify accepted work progresses. Exercise SQLite contention separately and verify existing database-busy handling. |
| AC-07 | During media delivery, replace a preview, issue conditional and range reads, remove a video, and revoke a user's access. Verify authorized active hovers keep their pinned version during replacement and that fresh unauthorized or removed-media requests are rejected. |
| AC-08 | Exercise current bundled and compatible clients. Verify existing response shapes, partial reuse, download limits, safe Retry, upload and bulk-clear recovery, playback order, and SSE reconciliation. Run the focused test-area union and the repository unit coverage gate before completing implementation. |

**Verification:** `not_run` for the proposed architecture. The baseline
reproduction and its measurements are recorded in [Bug 0094](../BUGS/bug-0094-library-hover-previews-stall-before-playback.md).
