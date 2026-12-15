# Immediate feedback for duplicate-index refresh

**Source:** Remaining Feature 0051 rollout item\
**Status:** Implemented in VDL `1.6.0`\
**Last refined:** 2026-11-08\
**Extends:** [Feature 0051](feature-0051-immediate-feedback-for-server-backed-interactions.md), [Feature 0034, Duplicate detection](feature-0034-find-duplicate-media-and-uniquely-name-imports.md)\
**Rollout:** [Shared requirements and inventory](../ARCHITECTURE/feature-0051-rollout.md#shared-requirements-for-the-remaining-specs)

## Decision summary

Retain the duplicate-index refresh button's immediate disabled/sending state and
make request acceptance distinct from background indexing completion. An
unknown refresh request is never automatically replayed. Existing indexing
ownership, background status, and result publication remain authoritative.

## User-visible behavior

- Immediately show **Requesting index refresh…** and prevent duplicate clicks.
  Retain the last confirmed duplicate results; pending request presentation
  must not erase them or imply that a scan has started or completed.
- A valid acceptance response ends sending state and displays the actual
  server status, such as **Indexing…**, or that a refresh is already running.
  Existing job progress and completion reconcile through SSE and normal reads.
- Keep background status when leaving/reopening History's Duplicates tab. An
  old callback cannot reopen it, reset a newer status, or steal focus.
- A definite rejection reports the request error. Unknown acceptance says
  **Refresh request not confirmed** and offers a bounded authorized status
  check. Do not turn a transport timeout into an indexing failure or silently
  request another full scan.
- A confirmed accepted job whose scan later fails is a job failure, not a
  rejected request. Preserve established last-good-result and error behavior.

## State and server contract

Keep indexing as a specialized background job, outside metadata FIFO queues.
Its server-side ownership rule must prevent competing refresh requests from
creating duplicate concurrent scans, including requests from different tabs.
Do not route individual file hashing/progress through the mutation coordinator.

Return canonical acceptance or existing-running status through the current
endpoint. The job status remains server-owned. Page-level sending state needs
only a discrete request lifecycle and auth/view tokens; it must not fabricate
metadata revisions or claim a receipt-capable job identity that does not exist.

This spec does not enable mutation replay. If later work adds it, a separate
durable acceptance record must correlate the exact request to one job and
define recovery before/after worker dispatch and process restart. An in-memory
single-flight guard or a status read showing some scan is running does not prove
which unknown request was accepted.

## Recovery and compatibility

Use one bounded authorized status check on lost acknowledgement or reconnect;
additional checks are user initiated. No polling or automatic replay is added.
If existing status cannot establish an unknown request's finality, retain the
uncertainty rather than manufacturing a rejection or dispatching a replacement.
An explicit later refresh must remain a deliberate new operation subject to
the server's admission/ownership rules.

Do not expose unauthorized paths, hashes, duplicate membership, or indexing
details in pending status, errors, diagnostics, or SSE. Clear private results
and ignore old callbacks on authentication reset.

## Acceptance criteria

1. A held request immediately disables its initiating control and shows sending
   while last confirmed results remain visible. Repeated clicks send once.
2. With SSE blocked, acknowledgement shows acceptance separately from completion;
   later status/refresh restores accurate running, failed, or completed state.
3. Drop acceptance, inject malformed success, and reconnect repeatedly: no
   automatic POST replay, polling loop, or duplicate scan occurs.
4. Competing tabs, restart during a scan, old status responses, and tab reopen
   preserve existing ownership and truthful background status.
5. Cover permission loss, logout, accessible announcements, both themes, and
   duplicate-index regressions, then complete shared implementation verification.

## Implementation

- `POST /api/duplicates/refresh` returns HTTP 202 with a disposition of
  `accepted` or `already_running` and the current scan status. Concurrent
  requests share the running scan. The SQLite generation orders scan snapshots.
- `GET /api/duplicates/refresh` returns the current scan status for an
  authenticated status check. `GET /api/duplicates` includes the same status
  alongside the authorized duplicate results. The scan status is one of
  `idle`, `running`, `completed`, or `failed`.
- The serial duplicate worker restarts an unfinished scan after process startup.
  A completed scan publishes replacement hashes and completion in one
  transaction. The current authorized index remains available while hashing.
- The browser stores request feedback in memory and scopes callbacks to the
  authentication epoch. A lost or invalid acknowledgement triggers one bounded
  status check. The scan generation cannot establish the outcome of that request.

## Verification

- `tests/run-area.py duplicates --layer python` passed all 18 tests.
- `tests/browser/run.py duplicates.spec.cjs` passed all eight tests in both
  Chromium and Firefox.
- `node --test tests/*.test.cjs` passed all 392 tests.
- `./tests/run-all.sh --unit` passed using Python 3.12. The suite ran 1,087
  tests with 11 skips, and `vdl.py` line coverage was 92.4% (9,989 of 10,805).
