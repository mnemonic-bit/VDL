import threading
import time
import unittest
from unittest import mock

import vdl
from tests.support.app_case import AppCase
from tests.support.fake_ytdlp import FakeYoutubeDL


FORMATS = [
    {
        "format_id": "v720",
        "ext": "mp4",
        "height": 720,
        "vcodec": "h264",
        "acodec": "none",
        "tbr": 900,
    },
    {
        "format_id": "v360",
        "ext": "mp4",
        "height": 360,
        "vcodec": "h264",
        "acodec": "none",
        "tbr": 500,
    },
    {
        "format_id": "a1",
        "ext": "m4a",
        "resolution": "audio only",
        "vcodec": "none",
        "acodec": "aac",
        "abr": 128,
    },
]


class FormatContractTest(AppCase):
    def test_summary_drops_source_urls_and_selects_best_video(self):
        summary = vdl.summarize_formats({"formats": [{**FORMATS[0], "url": "secret"}, *FORMATS[1:]]})
        self.assertTrue(all("url" not in item for item in summary))
        self.assertEqual(vdl.pick_best_format_id(summary), "v720")

    def test_audio_only_table_falls_back_to_best_audio_format(self):
        summary = vdl.summarize_formats({"formats": FORMATS[2:]})
        self.assertEqual(vdl.pick_best_format_id(summary), "a1")

    def test_probe_exposes_only_numeric_video_qualities(self):
        class Probe:
            def __init__(self, _options):
                pass

            def __enter__(self):
                return self

            def __exit__(self, *_exc):
                return False

            def extract_info(self, _url, download=False):
                return {"title": "fixture", "formats": FORMATS}

        with (mock.patch.object(vdl.yt_dlp, "YoutubeDL", Probe),
              mock.patch.object(vdl.url_probe, "extract_with_deadline",
                                side_effect=lambda url, options, timeout: vdl.url_probe.extract(url, options))):
            response = self.client.post("/api/probe", json={"url": "https://fixture.invalid"})
        self.assertEqual(response.get_json()["resolutions"], ["720p", "360p"])

    def test_async_probe_status_is_private_and_does_not_hold_media_reads(self):
        entered = threading.Event()
        release = threading.Event()
        worker_threads = []
        request_thread = threading.get_ident()
        self.insert('probe-media')
        self.finished_file('probe-media', data=b'readable')
        vdl.db_create_user('probe-viewer', 'viewer-password', 'normal')
        other = self.authenticated_client('probe-viewer', 'viewer-password')

        def extract(_url, _deadline):
            worker_threads.append(threading.get_ident())
            entered.set()
            release.wait(5)
            return {'title': 'fixture', 'resolutions': ['720p'], 'containers': ['mp4'], 'formats': []}

        headers = {'X-VDL-Async': '1'}
        with (mock.patch.object(vdl, '_extract_url_probe', side_effect=extract),
              mock.patch.object(vdl, 'PROBE_ACTIVE_PER_ACTOR', 1)):
            try:
                accepted = self.client.post('/api/probe', json={'url': 'https://fixture.invalid/private'}, headers=headers)
                self.assertEqual(accepted.status_code, 202)
                status_url = accepted.json['operation']['status_url']
                self.assertTrue(entered.wait(2))
                self.assertEqual(self.client.get(status_url).json['operation']['status'], 'running')
                self.assertEqual(other.get(status_url).status_code, 404)
                overload = self.client.post('/api/probe', json={'url': 'https://fixture.invalid/other'}, headers=headers)
                self.assertEqual(overload.status_code, 429)
                started = time.monotonic()
                self.assertEqual(self.client.get('/api/current-downloads').status_code, 200)
                with self.client.get('/api/file/probe-media', headers={'Range': 'bytes=0-3'}) as media:
                    self.assertEqual((media.status_code, media.data), (206, b'read'))
                self.assertLess(time.monotonic() - started, 1)
            finally:
                release.set()
            for _ in range(100):
                outcome = self.client.get(status_url).json
                if outcome['operation']['status'] != 'running':
                    break
                time.sleep(0.01)
        self.assertEqual(outcome['operation']['status'], 'succeeded')
        self.assertEqual(outcome['result']['title'], 'fixture')
        self.assertEqual(len(worker_threads), 1)
        self.assertNotEqual(worker_threads[0], request_thread)

    def test_restart_records_ephemeral_probe_input_as_interrupted(self):
        user_id = vdl.db_get_user_by_username('admin')['id']
        with vdl.db() as conn:
            conn.execute("INSERT INTO url_probes VALUES ('probe-id', ?, "
                         "(SELECT session_version FROM users WHERE id=?), 'running', NULL, ?, ?)",
                         (user_id, user_id, time.time(), time.time()))
        vdl.init_db()
        with mock.patch.object(vdl, '_extract_url_probe', side_effect=AssertionError('status started a probe')):
            status = self.client.get('/api/probe/probe-id')
        self.assertEqual(status.json['operation']['status'], 'interrupted')

    def test_combined_source_audio_selection_configures_audio_extraction(self):
        FakeYoutubeDL.reset()
        download_id = self.insert()
        vdl.db_update_download(download_id, requested_format="bestaudio/best")
        with (
            mock.patch.object(vdl.yt_dlp, "YoutubeDL", FakeYoutubeDL),
            mock.patch.object(vdl, "ffprobe_resolution", return_value=None),
        ):
            vdl.background_download("https://fixture.invalid/combined.mp4", download_id)
        download_options = next(options for options in FakeYoutubeDL.calls if "outtmpl" in options)
        self.assertEqual(
            download_options["postprocessors"],
            [{"key": "FFmpegExtractAudio", "preferredcodec": "m4a"}],
        )

    def test_mp4_probe_data_preserves_compatible_stream_extensions(self):
        summary = vdl.summarize_formats({"formats": FORMATS})
        video = [item for item in summary if item["ext"] == "mp4" and item["vcodec"] != "none"]
        audio = [item for item in summary if item["ext"] == "m4a" and item["acodec"] != "none"]
        self.assertTrue(video)
        self.assertTrue(audio)

    def test_canonical_unavailable_format_triggers_format_fallback(self):
        class UnavailableFormat(FakeYoutubeDL):
            attempts = []

            def download(self, urls):
                type(self).attempts.append(self.options["format"])
                if len(type(self).attempts) == 1:
                    raise vdl.yt_dlp.utils.DownloadError(
                        "Requested format is not available"
                    )
                return super().download(urls)

        FakeYoutubeDL.reset()
        UnavailableFormat.attempts = []
        download_id = self.insert("format20-canonical")
        with (
            mock.patch.object(vdl.yt_dlp, "YoutubeDL", UnavailableFormat),
            mock.patch.object(vdl, "ffprobe_resolution", return_value="360p"),
        ):
            vdl.background_download("https://fixture.invalid/video", download_id)

        row = vdl.db_list_downloads()[0]
        self.assertEqual(row["status"], "finished")
        self.assertEqual(row["requested_format"], "v360")
        self.assertEqual(UnavailableFormat.attempts, ["best", "v360"])

    def test_diagnostic_list_formats_text_does_not_trigger_format_fallback(self):
        class DiagnosticFailure(FakeYoutubeDL):
            attempts = []

            def download(self, urls):
                type(self).attempts.append(self.options["format"])
                if len(type(self).attempts) == 1:
                    raise vdl.yt_dlp.utils.DownloadError(
                        "HTTP 403; run --list-formats for diagnostics"
                    )
                return super().download(urls)

        FakeYoutubeDL.reset()
        DiagnosticFailure.attempts = []
        download_id = self.insert("format20")
        with (
            mock.patch.object(vdl.yt_dlp, "YoutubeDL", DiagnosticFailure),
            mock.patch.object(vdl, "ffprobe_resolution", return_value="360p"),
        ):
            vdl.background_download("https://fixture.invalid/video", download_id)

        row = vdl.db_list_downloads()[0]
        self.assertEqual(row["status"], "error")
        self.assertIn("HTTP 403", row["progress"])
        self.assertEqual(row["requested_format"], "best")
        self.assertEqual(DiagnosticFailure.attempts, ["best"])


if __name__ == "__main__":
    unittest.main()
