## 91. Library rotation can lose the More actions click and queue behind media checks

**Severity:** Medium. The reported failure blocked the GitHub Actions
deterministic gate. A controlled browser run also demonstrated that a Library
refresh can swallow a user click. The frequency and impact of the reported
production delays remain unknown.

**Reported revision:** `56b81bc9163a06980fd619497915ba0b294ab02c` (`0.69.8`).

**Related:** [Bug 0028](bug-0028-live-reconciliation-could-swallow-stop-clicks.md)
recorded a click lost during reconciliation. [Bug 0053](bug-0053-database-locks-fail-authenticated-api-requests.md)
introduced SQLite WAL and bounded handling for database contention.
[Bug 0054](bug-0054-live-refresh-overload-stalls-download-ui.md) addressed
refresh overload. [Bug 0067](bug-0067-container-startup-delays-previews-and-logs-sqlite-warnings.md)
addressed preview startup contention. [Bug 0090](bug-0090-library-thumbnails-lag-after-pagination-and-delete.md)
documents file-operation lock contention affecting thumbnail delivery.

### GitHub Actions failure

The **Run complete deterministic gate** step failed in the Chromium
Playwright suite with one failure, 848 passes, and exit code 1 after
19.2 minutes. The failing test was
`a generation change waits for inline rename to finish`. The preceding
`worker-recovery.spec.cjs` line records a passing test.
[GitHub Actions job](https://github.com/mnemonic-bit/VDL/actions/runs/46175040893/job/141071703434)

The test seeds finished video `rotation-edit`, enables rotation, then clicks
**More actions → Info → Edit name**. It spent the remainder of its
10-second test budget at the **Info** click on line 139. The log shows
Playwright waiting for the Info locator after the More actions click command
returned. The edit input, the subsequent rotation change, and the draft
retention assertion were never reached. The log listed a screenshot, error
context and trace, but the run listed zero published artifacts. The CI DOM,
pointer targets, refresh sequence, and HTTP statuses at the failure are
unavailable. [Browser test](../tests/browser/library-rotation.spec.cjs#L134)

### Browser reproduction and limits

Run the original test from a checkout of the pushed revision with the
documented browser dependencies. The native runner starts a Flask fixture
with a file-backed SQLite database and synthetic media.

```sh
python3 tests/browser/run.py library-rotation.spec.cjs \
    --grep 'a generation change waits for inline rename to finish' \
    --repeat-each=20
```

- **Unchanged test — passed.** All 20 Chromium runs passed on the pushed
  revision with Python 3.12.14 and SQLite 3.53.1. The original intermittent
  failure remains **inconclusive** locally.
- **Controlled pointer race — failed at the matching Info locator in 3/3
  runs.** Use a 500 × 1000 viewport. Seed `rotation-edit`, enable rotation and
  wait for its card's entrance animation to finish. Seed a second finished
  video that joins on renewal. Start a real pointer press on `rotation-edit`'s
  More actions button. Change `library_rotation_hours` to renew the rotation
  and order the intercepted Library response so the second video appears
  first. After the new card settles, release at the original coordinates.
  Pointer down hit `rotation-edit`, pointer up hit the second card, and
  `openMenuId` stayed null. The same Info locator timed out. As a control,
  complete the renewal and layout before pressing More actions. The Info
  click passed 3/3 times. Both runs used the file-backed fixture.

The press guard in `historyRefreshBlocked()` tracks an open menu and pointer
presses on buttons in `.row-actions`. The Library's More actions button lives
in `.history-card-caption .menu-wrap`, outside that selector. A response can
therefore reconcile and move a card while the button is being pressed. A
longer timeout after the click cannot open a menu when the click was lost.
The controlled reproduction adds a second card and renews during the press.
The CI test seeds one card and requests the next renewal only after opening
the editor. The missing press guard is a confirmed browser defect. Its role
in the original CI failure remains unverified. An entrance animation or a
refresh from initial page load, rotation setup, or a server-sent event (SSE)
may change hit testing during the one-card setup. The CI trace would
distinguish a missed click from a menu that opened and then became unavailable.
[Press guard](../static/app.js#L3996)
[Library card markup](../static/app.js#L5577)
[SSE reconciliation](../static/app.js#L11302)

### What SQLite and the media filesystem contribute

**A slow media check can queue Library reads in the application.**
`get_library()` holds `_rotation_lock` across snapshot resolution,
`_library_response_items()`, and JSON serialization. Snapshot resolution
checks media existence and resolves authorized paths. Asset readiness loads
metadata in batches, then checks file identity and cached paths. These
filesystem checks can run after the relevant SQLite reads have closed while
the application lock remains held. In an authenticated probe with 1,000
finished rows, the first Library request was held at a media eligibility
check after the list transaction returned. The second request reached
`_rotation_lock` and waited. Current Downloads returned HTTP 200 in 3 ms while
the gate was closed. Both Library requests returned HTTP 200 after release.
The probe establishes request coupling with rotation disabled and SQLite
responding normally. Production filesystem timing remains unknown.
[Library endpoint](../vdl.py#L9887)
[Asset readiness](../asset_generation.py#L301)

**Library work grows with the entire collection.** `db_list_downloads()`
loads rows and tags. Each call to `_download_command_snapshot()` issues one
query for the latest attempt and one query for the associated command.
The Library endpoint checks the files and returns the whole matching snapshot.
The browser slices the visible page and, while rotation is enabled, also reads
`/api/library-catalog`. In a synthetic authenticated benchmark with rotation
disabled, four samples per size, and tiny local files, the ordered Library
endpoint scaled as follows. The trace callback also adds some overhead.

| Finished rows | Traced SELECT statements | Median request time | JSON bytes |
| ---: | ---: | ---: | ---: |
| 1 | 14 | 5.9 ms | 1,139 |
| 100 | 212 | 22.7 ms | 104,666 |
| 1,000 | 2,039 | 193.4 ms | 1,048,766 |

At 1,000 rows the catalog alone took a 176.2 ms median and issued 2,038
SELECT statements. These measurements include Python and filesystem work.
They establish growth in query count and payload size on the current path.
The dominant cost on the real server remains unknown.

**SQLite supports indexes that could improve several query plans.** On a
migrated copy of the pushed schema,
`EXPLAIN QUERY PLAN` showed the following for representative query shapes.
Candidate indexes existed only in the disposable database during the probe.

| Query | Existing plan | Candidate and observed effect |
| --- | --- | --- |
| Finished downloads by creation time | Downloads scan and temporary sort | `downloads(status, created_at)` used a status lookup and removed the sort in the admin query shape tested. |
| Current Downloads across five statuses | Downloads scan and temporary sort | The same index enabled status lookups. The combined result still required a sort. |
| Distinct recorded download roots | Downloads scan and temporary distinct index | A partial covering index on `output_dir WHERE output_dir IS NOT NULL` removed the temporary distinct step. |
| Latest attempt by work ID | `attempts_work` lookup followed by a temporary sort | `download_attempts(work_id, started_at DESC, id DESC)` supplied the lookup and the requested order. |
| All rotation membership rows | Full membership scan | The query reads every member. The table already indexes `download_id` and has a unique index on `position`. |

Measure candidate indexes with admin and non-admin visibility predicates,
realistic status distribution, and concurrent progress writes before adding a
migration. Include the index maintenance cost in the write benchmark.
Even with improved plans, the per-item queries, file checks, JSON
size and application lock remain.
[SQLite query-plan documentation](https://sqlite.org/eqp.html)

**File-backed writes can be materially slower even when they succeed.** VDL
requires WAL at startup, uses per-operation connections with a 1-second SQLite
busy timeout, and serializes cooperating writes with `_db_lock`. The timeout
covers SQLite lock waits. Python lock waits happen before entering `db()` at
many call sites and are outside its execution and commit timing. Progress
callbacks update download and attempt state and publish a change after commit.
Browser refresh coalescing controls HTTP traffic. Progress callbacks still
take the database write path.

A 30-iteration WAL probe updating one row through `db()` measured median
connection/update/commit/close time of **6.905 ms on the local overlay** and
**0.101 ms on `/dev/shm` tmpfs**. Both were SQLite database files using WAL.
The measured interval includes the full operation. Prior local logs contain
temporary fixture paths under `/dev/shm`, and `AppCase`
creates a `downloads.db` file in its temporary directory. This verifies
RAM-backed filesystem use for those runs. VDL startup explicitly rejects the
literal `:memory:` database because it cannot enable WAL. Storage-sensitive
verification needs a persistent filesystem representative of the deployment.
Three existing contention tests passed locally with file-backed SQLite. They
covered concurrent WAL reads and writes and the retryable HTTP 503 produced
under a deliberately forced exclusive lock in rollback-journal mode.
[Contention tests](../tests/test_database_contention.py)
[SQLite WAL and filesystem requirements](https://sqlite.org/wal.html)

### Local fix in `0.69.10`

- Library refresh defers reconciliation while a pointer holds a card's More
  actions button. The browser regression releases a renewed response during
  the press, opens Info on the original card, and verifies the renewed order
  after the menu closes. The regression failed in three Chromium runs before
  the fix and passed in five after it. The original rename-generation test
  retains its 10-second timeout and passed with the new regression in Chromium
  and Firefox.
- Library GETs resolve trusted roots, check media and asset readiness, and
  serialize responses outside the rotation lock. The route retries if the
  generation changes or expires before return. Publishing a renewed rotation
  still serializes membership selection. The file-backed regression holds
  root resolution, media eligibility, or asset readiness and verifies a
  second Library GET completes before release, with rotation enabled and
  disabled. A second regression holds asset readiness during a preference
  save and verifies the first GET retries with the new generation.
- The deterministic GitHub Actions gate uploads Playwright diagnostics on
  failure. A controlled local failure verified that the original rename test
  writes an attachment with pointer targets, menu state, and Library snapshot
  application. The original CI failure's trigger remains inconclusive.

The Python 3.12 unit gate passed with 93.1% `vdl.py` line coverage. The
focused Python, Node.js, Chromium, and local-media checks passed, including
all 161 selected Chromium tests.

### Remaining production investigation

1. Capture a production slow interval with the VDL revision, Library size,
   active workers, database and media filesystem types, and affected routes.
   Correlate request and SSE timing with SQLite execution, commit and busy
   results, waits for `_db_lock` and `_rotation_lock`, and media and asset
   path checks. The reference container keeps `/data` and `/downloads` on
   separate volumes. Check the actual backing filesystems independently.
2. Reproduce the dominant production cost on persistent storage. Compare
   request p50 and p95 and writer throughput before and after the selected
   change. If the cost is in SQL, verify the actual query plans and query
   counts. If the cost is in file checks or lock scope, verify that unrelated
   requests can progress while media I/O is held. Preserve authorization,
   rotation snapshot consistency, and recovery after filesystem mutations.

Production measurements and the next GitHub Actions run are **not_run**.
