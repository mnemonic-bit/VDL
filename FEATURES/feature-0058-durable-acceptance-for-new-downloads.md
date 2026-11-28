# Durable acceptance for new downloads

**Source:** Feature 0051 rollout item\
**Status:** Implemented in version `0.61.0`\
**Last refined:** 2026-11-28\
**Extends:** [Feature 0051](feature-0051-immediate-feedback-for-server-backed-interactions.md), [Feature 0037, Probe readiness](feature-0037-show-download-probe-readiness.md)\
**Related:** [Feature 0057, Durable download commands](feature-0057-immediate-feedback-and-durable-download-commands.md)\
**Rollout:** [Shared requirements and inventory](../ARCHITECTURE/feature-0051-rollout.md#shared-requirements-for-the-remaining-specs)

## Decision summary

Admit a valid URL download locally, close the Download dialog, and show the
pending request in Current Downloads. A response lost after the server accepts
the download must be recoverable through one durable job identity. The worker
reports media availability and completion. [Bug 0085](../BUGS/bug-0085-download-dialog-waits-for-server-acceptance.md)

## User-visible behavior

- On local admission, capture the URL and selected options, close the dialog,
  and add one pending row to Current Downloads. Keep a closed drawer closed.
  Suppress repeat activation of the admitted draft and accept new drafts
  independently. If local admission is refused, keep the draft in the dialog
  and explain the refusal there.
- Give each pending row a stable presentation identity. Show that server
  persistence is unconfirmed. Omit playback, final paths, percentages, and
  worker controls until authorized server state supplies them.
- Map the local identity to the server's download, attempt, and job identities
  on correlated acceptance, even with SSE unavailable. Reconcile later worker
  updates with the same download. If a collection update arrives first, keep
  its authorized worker state and reconcile by identity when the acceptance
  arrives.
- Keep newer URL/options drafts independent of submitted requests. An old
  probe or submission callback must preserve the newer draft, dialog session,
  and focus. Keep definitely rejected input available from its drawer row.
- For an unknown outcome, show **Download request not confirmed** on the
  drawer row and offer the applicable recovery actions there. Keep receipt
  recovery tied to the original submission identity and allow intentional
  new submissions under fresh identities.
- Keep background submission feedback in Current Downloads. Continue to
  allow scrolling the main video list while submissions are pending or settle.

## State and server contract

Use a submission identity per user operation, not URL equality. Two deliberate
submissions of the same URL may be distinct jobs; identical replay of one
mutation ID must return the same accepted job.

In one current-authorized transaction, validate the selected options, admit a
durable job, create/link its download and single History attempt, and record
the acceptance receipt. Bind the exact submitted URL/options to its fingerprint.
Do not store cookies or credentials in receipt presentation or diagnostic logs.

Dispatch work only after durable acceptance. Recover interruption before
dispatch, during dispatch, and after worker start without two worker owners.
If startup recovery determines accepted work was interrupted, expose that
outcome and ordinary Resume/Retry rules rather than automatically creating a
replacement attempt. Never hold a database lock across extraction or download.

Return a correlated `accepted` outcome with durable identities, not a claim
that probing or downloading finished. Current download/History reads and
authorized job recovery converge on those same identities. Keep existing
scheduling, probe readiness, format fallback, and download status semantics.

The page action is `download.submit` in the `download-submission` domain.
Its conflict boundary is one local submission operation, independent of URL
equality or a future download's command revision. Current Downloads renders
admitted requests from the shared coordinator. The dialog owns unsubmitted
URL/options drafts and their generations. Current authentication authorizes
creation. Current target visibility also gates accepted-job recovery.
Canonical acceptance requires matching mutation correlation, a decimal-string
submission revision, and consistent download, job, and attempt identities. The
[architecture](../ARCHITECTURE/immediate-feedback-for-server-backed-interactions.md#new-download-acceptance)
records the wire decoder, dispatch boundary, and recovery responsibilities.

## Recovery and compatibility

Receipt/job lookup checks current authorization. Deliberate same-attempt replay
recovers the accepted operation; it never allocates new work. Receipt retention
must outlive any accepted job that still depends on it. Follow the parent's
expiry and serialized finality rules before resolving unknown acceptance.

On servers without the durable submission capability, retain immediate
delivery feedback and use the legacy response and authorized Current Downloads
reads. Receipt recovery and replay require the durable capability. Mutation
requests bypass GET contention retries. Reload or account change clears the
page's request queue. This spec covers submissions from the Download dialog.

## Acceptance criteria

1. Hold a submission before it reaches the server. Verify that local admission
   closes the dialog and adds a pending row while keeping the drawer closed.
   Submit a second draft, verify that each row retains its captured input, and
   verify that repeat activation of an admitted draft issues one request.
2. Deliver acceptance with SSE blocked, then verify that worker updates
   reconcile to the same download. Repeat with an authorized collection update
   arriving first. Verify that a newer dialog draft stays intact in both orders.
3. Lose the response after acceptance and replay concurrently: only one job
   and attempt exist. Intentional fresh submissions can still create new work.
4. Crash before/after dispatch and worker ownership registration: recovery
   produces one owner or a truthful interrupted outcome, never duplicate work.
5. Test malformed acknowledgements, invalid options, authorization loss,
   expiry, logout, accessible pending/error states, and both themes. Complete
   shared verification and probe, scheduling, and History regressions.
6. Verify that rejection and an unknown outcome stay in their drawer rows.
   Verify that a local admission refusal stays with the draft and that the
   main video list remains scrollable without submission feedback. Reload
   with an unsent request and again after server acceptance. Verify that the
   unsent request disappears, the accepted download appears once, and neither
   request is replayed. [Bug 0085 acceptance criteria](../BUGS/bug-0085-download-dialog-waits-for-server-acceptance.md#acceptance-criteria)
