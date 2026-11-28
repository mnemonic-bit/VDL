import os
import unittest
from pathlib import Path
from unittest import mock

import vdl
from tests.support.app_case import AppCase
from tests.support.fake_ytdlp import FakeYoutubeDL


class DownloadRequestTest(AppCase):
    def setUp(self):
        super().setUp()
        FakeYoutubeDL.reset()

    def test_missing_url_returns_400_without_creating_a_row(self):
        response = self.client.post("/api/download", json={})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(vdl.db_list_downloads(), [])

    def test_format_override_and_probe_title_are_persisted_on_their_row(self):
        with (
            mock.patch.object(vdl, "background_download"),
            self.start_immediately(),
        ):
            response = self.client.post(
                "/api/download",
                json={"url": "https://fixture.invalid/video", "format": "v360+a1", "title": "Probed video"},
            )
        row = vdl.db_get_download(response.get_json()["id"])
        self.assertEqual(row["requested_format"], "v360+a1")
        self.assertEqual(row["title"], "Probed video")

    def test_legacy_submission_accepts_null_title(self):
        with mock.patch.object(vdl, "enqueue_download"):
            response = self.client.post(
                "/api/download",
                json={"url": "https://fixture.invalid/video", "title": None},
            )
        self.assertEqual(response.status_code, 200)
        self.assertIsNone(vdl.db_get_download(response.json["id"])["title"])

    def test_custom_filename_reaches_output_template_and_preserves_extension(self):
        with (
            mock.patch.object(vdl.yt_dlp, "YoutubeDL", FakeYoutubeDL),
            mock.patch.object(vdl, "ffprobe_resolution", return_value="360p"),
            self.start_immediately(),
        ):
            response = self.client.post(
                "/api/download",
                json={
                    "url": "https://fixture.invalid/video",
                    "filename": "chosen-name.webm",
                },
            )
        row = vdl.db_get_download(response.get_json()["id"])
        self.assertEqual(os.path.basename(row["filename"]), f"chosen-name_{row['id']}.mp4")
        self.assertEqual(row["display_filename"], "chosen-name.mp4")
        self.assertEqual(row["requested_filename"], "chosen-name")

    def test_same_named_downloads_preserve_occupied_and_claimed_destinations(self):
        occupied = Path(self.download_dir, 'fixture_collide.mp4')
        occupied.write_bytes(b'original')
        claimed = Path(self.download_dir, 'fixture (1)_collide.mp4')
        self.insert('other-owner')
        vdl.db_update_download('other-owner', status='finished', filename=str(claimed))
        with (
            mock.patch.object(vdl.yt_dlp, 'YoutubeDL', FakeYoutubeDL),
            mock.patch.object(vdl, 'ffprobe_resolution', return_value='360p'),
        ):
            for download_id in ('collide', 'another'):
                self.insert(download_id)
                vdl.background_download('https://fixture.invalid/video', download_id)
        first = vdl.db_get_download('collide')
        second = vdl.db_get_download('another')
        self.assertEqual(first['filename'], str(Path(self.download_dir, 'fixture (2)_collide.mp4')))
        self.assertNotEqual(first['filename'], second['filename'])
        self.assertEqual(first['display_filename'], 'fixture.mp4')
        self.assertEqual(first['display_filename'], second['display_filename'])
        self.assertEqual(Path(first['filename']).read_bytes(), b'fixture-media')
        self.assertEqual(Path(second['filename']).read_bytes(), b'fixture-media')
        self.assertFalse(claimed.exists())
        with vdl.db() as conn:
            snapshots = conn.execute("SELECT filename FROM download_attempts WHERE work_id IN ('collide', 'another')").fetchall()
        self.assertEqual([row['filename'] for row in snapshots], ['fixture.mp4', 'fixture.mp4'])
        self.assertEqual(self.client.post('/api/remove/collide').status_code, 200)
        self.assertEqual(occupied.read_bytes(), b'original')
        self.assertTrue(Path(second['filename']).is_file())

    def test_collision_suffix_fits_the_filesystem_name_limit(self):
        download_id = 'long-name'
        limit = os.pathconf(self.download_dir, 'PC_NAME_MAX')
        stem = 'a' * (limit - len(download_id) - len('_.mp4'))
        occupied = Path(self.download_dir, f'{stem}_{download_id}.mp4')
        occupied.write_bytes(b'original')
        self.insert(download_id)
        vdl.db_update_download(download_id, requested_filename=stem)
        with (
            mock.patch.object(vdl.yt_dlp, 'YoutubeDL', FakeYoutubeDL),
            mock.patch.object(vdl, 'ffprobe_resolution', return_value='360p'),
        ):
            vdl.background_download('https://fixture.invalid/video', download_id)
        row = vdl.db_get_download(download_id)
        self.assertEqual(row['status'], 'finished')
        self.assertEqual(row['display_filename'], stem + '.mp4')
        self.assertTrue(os.path.basename(row['filename']).endswith(f' (1)_{download_id}.mp4'))
        self.assertEqual(len(os.fsencode(os.path.basename(row['filename']))), limit)
        self.assertEqual(occupied.read_bytes(), b'original')

    def test_custom_filename_accepts_only_safe_bare_names(self):
        with (
            mock.patch.object(vdl, "background_download"),
            self.start_immediately(),
        ):
            for filename in ("../escape", "a/b", "a\\b", "\x00", ".", "..", "a\r\nb", "\ud800"):
                with self.subTest(filename=filename):
                    response = self.client.post(
                        "/api/download",
                        json={
                            "url": "https://fixture.invalid/video",
                            "filename": filename,
                        },
                    )
                    self.assertEqual(response.status_code, 400)
        self.assertEqual(vdl.db_list_downloads(), [])


if __name__ == "__main__":
    unittest.main()
