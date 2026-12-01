"""Deterministic Flask fixture used only by the Playwright regression tier."""

import base64
import os
import shutil
import sys
import threading
import time

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

import vdl  # noqa: E402
from flask import jsonify, request  # noqa: E402
from tests.support.fake_ytdlp import FakeYoutubeDL  # noqa: E402


vdl.yt_dlp.YoutubeDL = FakeYoutubeDL
vdl._extract_url_probe = lambda url, _timeout: vdl.url_probe.extract(url, {})
vdl.ffprobe_resolution = lambda _path: "360p"
# Most fixture rows contain dummy video bytes. Native extraction makes bulk
# seeding depend on ffmpeg availability and CPU scheduling; the unit and media
# tiers exercise real thumbnail generation.
vdl.generate_video_thumbnail = lambda *_: False
upload_inspection_gate = threading.Event()
upload_inspection_gate.set()
bulk_clear_failure_ids = set()
original_removal_checkpoint = vdl._removal_checkpoint
asset_holds = {}
fixture_thumbnail = base64.b64decode(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkK"
    "DA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQ"
    "EBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAABAAEDASIAAhEBAxEB/8QA"
    "FQABAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAA"
    "AAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJVAA//Z"
)


class AssetHold:
    def __init__(self, target):
        self.target = target
        self.started = False
        self.active = threading.Event()
        self.release = threading.Event()

    def wait(self):
        # Removal can reach the checkpoint again for the next sidecar.
        if self.started:
            return
        self.started = True
        self.active.set()
        try:
            self.release.wait(15)
        finally:
            self.active.clear()


def removal_checkpoint(phase, operation):
    if phase == "prepared" and operation["target_id"] in bulk_clear_failure_ids:
        raise OSError("Fixture cleanup unavailable")
    hold = asset_holds.get("removal")
    if hold and phase == "anchor_created" and operation["target_id"] == hold.target:
        hold.wait()
    original_removal_checkpoint(phase, operation)


vdl._removal_checkpoint = removal_checkpoint


def generate_test_asset(kind, source, destination):
    hold = asset_holds.get("montage")
    if hold and kind == "montage" and os.path.basename(source) == hold.target:
        hold.wait()
    with open(destination, "wb") as output:
        output.write(fixture_thumbnail if kind == "thumbnail" else b"cached-montage")
    return True


def inspect_uploaded_video(_path):
    upload_inspection_gate.wait(5)
    return "360p"


vdl.inspect_uploaded_video = inspect_uploaded_video
initial_admin = vdl.db_get_initial_admin()
if initial_admin is not None:
    vdl.db_set_initial_admin_password(
        initial_admin["id"], "browser-test-password"
    )


@vdl.app.post("/__test__/reset")
def test_reset():
    upload_inspection_gate.set()
    bulk_clear_failure_ids.clear()
    for row in vdl.db_list_downloads():
        if row["status"] in ("starting", "downloading", "paused"):
            vdl.request_cancel(row["id"])
    with vdl._file_operation_lock, vdl._db_lock, vdl.db() as connection:
        connection.execute("DELETE FROM bulk_clear_targets")
        connection.execute("DELETE FROM bulk_clear_scopes")
        connection.execute("DELETE FROM playlists")
        connection.execute("DELETE FROM upload_operations")
        connection.execute("DELETE FROM downloads")
        connection.execute("DELETE FROM download_attempts")
        # A reset represents a new isolated database, including identities and
        # recovery records that production deliberately retains after deletion.
        connection.execute("DELETE FROM retired_download_ids")
        connection.execute("DELETE FROM mutation_receipts")
        connection.execute("DELETE FROM download_commands")
        connection.execute("DELETE FROM removal_operations")
        connection.execute("DELETE FROM rename_operations")
        connection.execute("DELETE FROM preferences")
    with vdl._cancel_lock:
        vdl._cancel_flags.clear()
        vdl._pause_flags.clear()
    with vdl._playback_sessions_lock:
        vdl._playback_sessions.clear()
    vdl.init_db()
    vdl._bandwidth.configure("0")
    FakeYoutubeDL.reset()
    return jsonify({"ok": True})


@vdl.app.post("/__test__/bulk-clear-failure")
def test_bulk_clear_failure():
    data = request.get_json() or {}
    if data.get("enabled"):
        bulk_clear_failure_ids.add(data["id"])
    else:
        bulk_clear_failure_ids.discard(data["id"])
    return jsonify({"ok": True})


@vdl.app.route("/__test__/asset-hold/<kind>", methods=["GET", "POST", "DELETE"])
def test_asset_hold(kind):
    if kind not in ("removal", "montage", "publication"):
        return jsonify({"error": "Unknown asset hold"}), 404
    if request.method == "GET":
        hold = asset_holds.get(kind)
        return jsonify({"active": hold is not None and hold.active.is_set()})
    if request.method == "POST":
        asset_holds[kind] = AssetHold(request.get_json()["target"])
        if kind in ("montage", "publication"):
            queue = vdl._get_asset_queue()
            queue.generate = generate_test_asset
            if kind == "publication":
                def sync_publication(path):
                    hold = asset_holds.get("publication")
                    if hold and os.path.basename(path).startswith(f".vdl_{hold.target}.preview-"):
                        hold.wait()
                    type(queue)._sync_file(path)

                queue._sync_file = sync_publication
            vdl.start_asset_generation()
    else:
        hold = asset_holds.pop(kind, None)
        if hold:
            hold.release.set()
        if kind in ("montage", "publication"):
            vdl.stop_asset_generation()
            queue = vdl._get_asset_queue()
            queue.generate = vdl._generate_asset
            if kind == "publication" and "_sync_file" in vars(queue):
                del queue._sync_file
    return jsonify({"ok": True})


@vdl.app.post("/__test__/hold-uploads")
def test_hold_uploads():
    upload_inspection_gate.clear()
    return jsonify({"ok": True})


@vdl.app.post("/__test__/release-uploads")
def test_release_uploads():
    upload_inspection_gate.set()
    return jsonify({"ok": True})


@vdl.app.post("/__test__/hold-downloads")
def test_hold_downloads():
    FakeYoutubeDL.block_downloads = True
    FakeYoutubeDL.release.clear()
    return jsonify({"ok": True})


@vdl.app.post("/__test__/release-downloads")
def test_release_downloads():
    FakeYoutubeDL.release.set()
    return jsonify({"ok": True})


@vdl.app.post("/__test__/row")
def test_row():
    data = request.get_json() or {}
    download_id = data.get("id", "browser1")
    if vdl.db_get_download(download_id) is None:
        owner_name = data.get("downloaded_by", "admin")
        owner = vdl.db_get_user_by_username(owner_name)
        vdl.db_insert_download(
            download_id,
            data.get("url", "https://fixture.invalid/video"),
            owner["id"] if owner else None,
            owner["username"] if owner else owner_name,
        )
    filename = None
    if data.get("file"):
        os.makedirs(os.environ["DOWNLOADS_DIR"], exist_ok=True)
        filename = os.path.join(os.environ["DOWNLOADS_DIR"], data.get("name", "fixture.mp4"))
        if data.get("media_fixture") in {
            "crossfade", "clips-red", "edges", "fit-4-3", "fit-portrait", "fit-wide", "fit-16-9",
        }:
            shutil.copyfile(
                os.path.join(os.path.dirname(__file__), "fixtures", data["media_fixture"] + ".webm"),
                filename,
            )
        else:
            with open(filename, "wb") as output:
                output.write(bytes(range(100)))
    updates = {
        key: value for key, value in data.items()
        if key in {
            "status", "progress", "resolution", "filesize", "speed", "eta",
            "title", "finished_at", "formats", "requested_format",
            "downloaded_bytes", "total_bytes",
            "duration_seconds", "media_metadata_probed", "display_filename", "requested_filename",
        }
    }
    if filename:
        updates["filename"] = filename
        updates["output_dir"] = os.path.dirname(filename)
    if data.get("status") in ("finished", "error", "cancelled", "interrupted"):
        updates.setdefault("finished_at", time.time())
    if updates:
        vdl.db_update_download(download_id, **updates)
    if filename and data.get("montage"):
        entry = vdl.db_get_download(download_id)
        preview_path = vdl._preview_path(entry)
        encoded_montage = data.get("montage_base64")
        with open(preview_path, "wb") as montage:
            montage.write(base64.b64decode(encoded_montage) if encoded_montage else b"cached-montage")
        queue = vdl._get_asset_queue()
        with vdl._db_lock, vdl.db() as connection:
            queue.maintenance.add_delivery(connection, entry, queue._identity(filename),
                                           vdl._PREVIEW_CACHE_VERSION, preview_path)
            queue.previews.set_state(connection, download_id, "ready", vdl._PREVIEW_CACHE_VERSION)
    if filename and data.get("thumbnail"):
        thumbnail_path = vdl._thumbnail_path(vdl.db_get_download(download_id))
        with open(thumbnail_path, "wb") as image:
            image.write(fixture_thumbnail if data["thumbnail"] == "decodable" else b"\xff\xd8cached-frame\xff\xd9")
        # Publication registers the thumbnail before the fixture writes its bytes.
        with vdl._db_lock, vdl.db() as connection:
            connection.execute(
                "UPDATE generated_assets SET state='ready', source=? "
                "WHERE download_id=? AND kind='thumbnail'",
                (vdl.AssetQueue._identity(filename), download_id),
            )
    if data.get("visibility") in ("public", "private"):
        vdl.db_set_download_visibility(download_id, data["visibility"])
    if data.get("source_type") in ("upload", "download"):
        with vdl._db_lock, vdl.db() as connection:
            connection.execute(
                "UPDATE downloads SET source_type = ? WHERE id = ?",
                (data["source_type"], download_id),
            )
    if data.get("mounted_import") is True and filename:
        with vdl._db_lock, vdl.db() as connection:
            connection.execute(
                "UPDATE downloads SET ingest_source_path = ? WHERE id = ?",
                (filename, download_id),
            )
    if data.get("browser_authenticated") is True:
        with vdl._db_lock, vdl.db() as connection:
            connection.execute(
                "UPDATE downloads SET browser_authenticated = 1, "
                "visibility = 'private' WHERE id = ?",
                (download_id,),
            )
    return jsonify(vdl.db_get_download(download_id))


@vdl.app.get("/__test__/preview-work/<download_id>")
def test_preview_work(download_id):
    with vdl.db() as connection:
        jobs = connection.execute(
            "SELECT state, attempts, generation FROM preview_jobs WHERE download_id=? ORDER BY id",
            (download_id,),
        ).fetchall()
        queued = connection.execute(
            "SELECT COUNT(*) FROM preview_queue JOIN preview_jobs ON preview_queue.job_id=preview_jobs.id "
            "WHERE preview_jobs.download_id=?",
            (download_id,),
        ).fetchone()[0]
    return jsonify({"jobs": [dict(job) for job in jobs], "queued": queued})


@vdl.app.post("/__test__/preferences")
def test_preferences():
    vdl.db_set_preferences(request.get_json() or {})
    return jsonify(vdl.db_get_preferences())


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "5000"))
    vdl.app.run(host="0.0.0.0", port=port, debug=False, threaded=True)
