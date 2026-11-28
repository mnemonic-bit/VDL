import os
import unittest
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
        self.assertEqual(os.path.basename(row["filename"]), "chosen-name.mp4")

    def test_custom_filename_accepts_only_safe_bare_names(self):
        with (
            mock.patch.object(vdl, "background_download"),
            self.start_immediately(),
        ):
            for filename in ("../escape", "a/b", "a\\b", "\x00", ".", ".."):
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
