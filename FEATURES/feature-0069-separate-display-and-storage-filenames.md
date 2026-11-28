# Separate display and storage filenames

**Source:** User request to keep unique server filenames and readable video filenames\
**Status:** Implemented in 0.69.9\
**Baseline:** Commit `67f3c77`, application version `0.69.0`\
**Related:** [Feature 0034, unique mounted imports](feature-0034-find-duplicate-media-and-uniquely-name-imports.md) and [Feature 0053, immediate feedback for rename](feature-0053-immediate-feedback-and-safe-recovery-for-rename.md)

## User-visible behavior

Give each finished media entry a **display filename**, the editable basename
shown in VDL and suggested when the browser saves a copy. Keep the **storage
path**, the server-side path recorded for that entry, stable when the user
renames it. Multiple entries may share a display filename. Each newly
published file must have a unique storage path, even when two requests use
the same name and extension.

For example, VDL can show `Evening walk.mp4` for a file stored as
`Evening walk_9ca79d6b.mp4`. Renaming the entry to `Park walk.mp4`
changes its filename in VDL and the suggested name of the next saved copy.
Playback and file operations still resolve to `Evening walk_9ca79d6b.mp4`.

Apply the display filename to filename labels, the rename editor, filename
search, and the attachment filename for browser downloads. Include History,
Library, Info, and any playlist or duplicate views that show a filename.
Keep the source title as separate metadata and preserve the views that use it
as their label. Use the display filename for new finished-attempt snapshots.
Preserve previously recorded download-attempt snapshots.

## Publishing and naming

At the baseline, `background_download` includes the download ID in yt-dlp's
output template. A custom filename triggers a final move to an unsuffixed path,
while the default filename exposes the ID suffix through the stored basename.
Browser uploads allocate a different stored basename on collision. Mounted
imports already record an independent display filename under Feature 0034.

| Source | Initial display filename | Storage path |
| --- | --- | --- |
| URL or companion download with default naming | Final yt-dlp basename with the VDL-generated ID suffix removed. | Retain the ID-suffixed final output. |
| URL or companion download with a custom filename | Validated custom stem plus the actual final extension. | Retain the ID-suffixed final output. |
| Browser upload | Validated source basename. | Keep collision-safe publication. Any collision suffix belongs to the storage path. |
| Mounted import | Validated source basename. | Keep the UUID-suffixed allocation defined in Feature 0034. |

Record the display filename and storage path in the same publication that
marks the entry `finished`. Use the extension of the final file after
post-processing, including merged video and audio-only output. Preserve
ownership of partial files across cancellation, restart, and resume. Collision
handling must preserve the bytes and ownership of any existing file.

## Existing entries

Reuse `downloads.filename` for the storage path and
`downloads.display_filename` for the display filename. Keep the submitted
name in `requested_filename` when the source recorded one. Migrate existing
finished entries with a missing display filename as follows.

- For URL and companion downloads, remove one trailing `_<entry ID>` from
  the stored stem when the stored basename matches the legacy VDL output
  template and available rename history supports that interpretation. Preserve
  the stem of a known user rename. Use the stored basename if the origin of
  the suffix is ambiguous.
- For browser uploads, use the recorded source basename when the stored name
  is the original name or a name assigned by upload collision handling.
  Preserve a known later rename. Use the stored basename when the source name
  is unavailable or the origin of a difference is ambiguous.
- Preserve every existing display filename. For other entries with a stored
  basename and no established source name, seed the display filename from the
  stored basename.

Apply migration after recovery of existing filesystem rename operations.
Preserve journal and receipt handling for any unresolved legacy operation and
defer migration of its affected entries until recovery settles. Make the
migration safe to rerun. Keep storage paths, files, and entry IDs stable during
migration. Publish migrated names through the existing revision contract.

## Rename and file access

Use the display-only rename path for every finished entry, including legacy
entries. Validate the basename using the existing rename rules and keep the
actual extension. Accept duplicate display filenames, including a name that
matches another file's stored basename. A rename updates only the target
entry's display filename, even when older entries share a storage path.

Use Feature 0053's pending feedback, revision checks, and receipt recovery.
When a rename commits, persist its display filename and receipt together.
The confirmed display filename takes precedence over the original submitted
name in filename views and saved-copy responses. Pending rename text supplies
immediate feedback while the saved-copy response uses the confirmed name.
Ordinary browser responses must keep server filesystem paths private.

Resolve playback, previews, hashing, and removal through the row's storage
path and existing access checks. Serve the attachment using the display
filename while reading the same file as playback. A display-only rename must
preserve active playback, preview identity, and duplicate group membership.

## Acceptance criteria

| ID | Verification | Expected result |
| --- | --- | --- |
| AC-01 | Finish default and custom URL downloads, including companion submission and an output whose extension changes during post-processing. | Each entry stores an ID-suffixed path and a readable display filename with the actual extension. The custom name appears without the ID. |
| AC-02 | Publish two same-named URL downloads, two same-named browser uploads, and two same-named mounted imports. Include an occupied destination in a publication test. | Each pair has matching display filenames and distinct storage paths. Existing files retain their original bytes. |
| AC-03 | Rename one finished entry to a display filename used by another. Inspect both rows and the filesystem, then reload. Include an entry whose original name was submitted by the user. | Only the target display filename changes. Both paths, inodes, and file contents are preserved. The confirmed name survives reload and takes precedence over the submitted name. |
| AC-04 | Open filename labels, search by the new filename, and save a browser copy. Repeat with a name containing spaces and Unicode. | Labels and search use the confirmed display filename. The attachment suggests the same filename and contains the bytes streamed for that entry. Browser payloads keep storage paths private. |
| AC-05 | Migrate fixtures with a VDL-generated suffix, an uploaded collision name, an existing display filename, a prior rename, and an ambiguous suffix. Run migration again after renaming a migrated entry. | Recognized suffixes disappear from display filenames. Existing display filenames and known renames survive. Ambiguous names use their stored basenames. The second run preserves paths, display filenames, and revisions. |
| AC-06 | Hold a rename response, replay a committed request after response loss, and submit a stale revision and an invalid basename. Recover a legacy journal across an upgrade. | Pending feedback and recovery follow Feature 0053. Replay returns the original result. Stale or invalid requests preserve the confirmed name, and legacy recovery settles before affected rows migrate. |
| AC-07 | Resume a partial download. Rename a finished entry during playback, then request its preview and delete it while another entry has the same display filename. | The download reuses its partial data. Playback and preview still resolve to the original file. Deletion targets the selected entry's file and preserves the other entry's file. |
