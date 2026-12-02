import os
import threading
import unittest
from unittest import mock
from urllib.parse import quote

import vdl
from tests.support.app_case import AppCase


class PlaybackTest(AppCase):
    def test_video_diagnostics_start_on_first_body_and_ignore_downloads_and_cache_hits(self):
        payload = bytes(range(100))
        self.finished_file(data=payload)
        route = '/api/media-diagnostics/video/test0001'
        interaction = 'a' * 32
        diagnostic = {'action': 'start', 'channel': 'player-tab', 'interaction_id': interaction, 'revision': 1}
        url = '/api/file/test0001?media_channel=player-tab'

        def events():
            return list(reversed(self.client.get('/api/system/logs?severity=debug').json['items']))

        self.assertEqual(self.client.post(route, json=diagnostic).status_code, 204)
        with self.client.get(url) as info_stream:
            self.assertEqual(info_stream.data, payload)
            etag = info_stream.headers['ETag']
        self.assertEqual(events(), [])
        self.assertEqual(self.client.post('/api/preferences', json={'log_level': 'debug'}).status_code, 200)
        self.assertEqual(self.client.post(route, json=diagnostic).status_code, 202)
        with self.client.get(url + '&download=1') as attachment:
            self.assertEqual(attachment.data, payload)
        with self.client.get(url, headers={'Sec-Purpose': 'prefetch'}) as prefetched:
            self.assertEqual(prefetched.data, payload)
        with self.client.get('/api/file/test0001') as untracked:
            self.assertEqual(untracked.data, payload)
        with self.client.get(url, headers={'If-None-Match': etag}) as cached:
            self.assertEqual(cached.status_code, 304)
            self.assertEqual(cached.data, b'')
        self.assertEqual([row['event_type'] for row in events()], ['video_clicked'])

        read = vdl._MediaFile.read
        observed_before_first_byte = []

        def observe(media, size=-1):
            if not observed_before_first_byte:
                observed_before_first_byte.extend(row['event_type'] for row in events())
            return read(media, size)

        with mock.patch.object(vdl._MediaFile, 'read', observe):
            with self.client.get(url, headers={'Range': 'bytes=0-4'}) as first:
                self.assertEqual(first.data, payload[:5])
        self.assertEqual(observed_before_first_byte, ['video_clicked'])
        with self.client.get(url, headers={'Range': 'bytes=50-59'}) as later:
            self.assertEqual(later.data, payload[50:60])
        rows = events()
        self.assertEqual([row['event_type'] for row in rows], ['video_clicked', 'video_delivery_started'])
        self.assertEqual([row['data']['interaction_id'] for row in rows], [interaction, interaction])
        self.assertGreaterEqual(rows[-1]['data']['elapsed_ms'], 0)
        self.assertEqual(rows[-1]['data']['download_id'], 'test0001')

    def test_native_video_tabs_share_the_media_url_and_have_distinct_diagnostic_events(self):
        self.finished_file(data=b'video')
        self.assertEqual(self.client.post('/api/preferences', json={'log_level': 'debug'}).status_code, 200)
        interaction_ids = ('a' * 32, 'f' * 32)
        paths = [f'/api/play-video/test0001/{interaction_id}' for interaction_id in interaction_ids]
        self.assertEqual(self.client.get(paths[0], headers={'Sec-Purpose': 'prefetch'}).status_code, 200)
        self.assertEqual(self.client.get('/api/system/logs?severity=debug').json['total'], 0)
        for path in paths:
            opened = self.client.get(path)
            self.assertEqual(opened.status_code, 200)
            self.assertEqual(opened.headers['Referrer-Policy'], 'same-origin')
            self.assertIn(b'src="/api/file/test0001"', opened.data)
            self.assertEqual(self.client.get(path).status_code, 200)
        for path in reversed(paths):
            with self.client.get('/api/file/test0001', headers={'Referer': f'http://localhost{path}'}) as video:
                self.assertEqual(video.data, b'video')
        items = self.client.get('/api/system/logs?severity=debug').json['items']
        self.assertCountEqual(
            [(row['data']['interaction_id'], row['event_type']) for row in items],
            [(interaction_id, event_type) for interaction_id in interaction_ids
             for event_type in ('video_clicked', 'video_delivery_started')],
        )

    def test_diagnostics_write_failure_preserves_media_and_invisible_actions_are_rejected(self):
        self.finished_file(data=b'video')
        self.assertEqual(self.client.post('/api/preferences', json={'log_level': 'debug'}).status_code, 200)
        diagnostic = {'action': 'start', 'channel': 'player-tab', 'interaction_id': 'a' * 32, 'revision': 1}
        route = '/api/media-diagnostics/video/test0001'
        with mock.patch.object(vdl._get_asset_queue().maintenance, 'log_event', side_effect=OSError('unavailable')):
            self.assertEqual(self.client.post(route, json=diagnostic).status_code, 202)
            with self.client.get('/api/file/test0001?media_channel=player-tab') as response:
                self.assertEqual(response.data, b'video')
        vdl.db_set_download_visibility('test0001', 'private')
        vdl.db_create_user('member', 'test-password', 'normal')
        member = self.authenticated_client('member')
        self.assertEqual(member.post(route, json=diagnostic).status_code, 404)
        path = '/api/play-video/test0001/' + diagnostic['interaction_id']
        self.assertEqual(member.get(path).status_code, 404)
        self.assertEqual(member.get('/api/system/logs').status_code, 403)
        self.assertEqual(vdl.app.test_client().post(route, json=diagnostic).status_code, 401)

    def test_async_catalog_uses_recorded_readiness_while_eligibility_refresh_waits(self):
        self.finished_file('catalog')
        entered, release = threading.Event(), threading.Event()

        def scan(_database):
            entered.set()
            self.assertTrue(release.wait(5))

        with mock.patch.object(vdl, '_refresh_library_eligibility', side_effect=scan), \
                mock.patch.object(vdl.AssetQueue, '_source', side_effect=AssertionError('request resolved an asset path')):
            try:
                response = self.client.get('/api/library-catalog', headers={'X-VDL-Async': '1'})
                self.assertEqual(response.status_code, 200)
                self.assertEqual([item['id'] for item in response.json], ['catalog'])
                self.assertTrue(entered.wait(2))
                self.assertEqual(response.json[0]['assets']['thumbnail'], 'queued')
            finally:
                release.set()
                if vdl._library_eligibility_refresh is not None:
                    vdl._library_eligibility_refresh.result(timeout=5)

    def test_quality_classification_uses_compact_standard_tiers(self):
        cases = {
            "7680x4320": "8k",
            "2160p": "4k",
            "2560x1440": "2k",
            "1080p": "1080p",
            "720p": "720p",
            "480p": "480p",
            "360p": "360p",
            "240p": "240",
            "audio only": None,
            None: None,
        }
        for resolution, expected in cases.items():
            with self.subTest(resolution=resolution):
                self.assertEqual(
                    vdl.classify_video_quality(resolution), expected
                )

    def test_preview_activation_counts_views_but_media_requests_do_not(self):
        self.finished_file()
        vdl.db_update_download("test0001", resolution="2160p")

        media = self.client.get("/api/file/test0001")
        media.close()
        self.assertEqual(vdl.db_get_download("test0001")["view_count"], 0)

        first = self.client.post("/api/view/test0001")
        second = self.client.post("/api/view/test0001")

        self.assertEqual(first.get_json(), {
            "id": "test0001", "view_count": 1,
        })
        self.assertEqual(second.get_json(), {
            "id": "test0001", "view_count": 2,
        })
        row = self.client.get("/api/library").get_json()[0]
        self.assertEqual(row["view_count"], 2)
        self.assertEqual(row["quality"], "4k")

    def test_view_count_rejects_unplayable_rows(self):
        self.insert("active01")
        self.assertEqual(
            self.client.post("/api/view/active01").status_code, 404
        )
        self.assertEqual(
            self.client.post("/api/view/missing1").status_code, 404
        )

    def test_stored_path_survives_preference_change_and_supports_ranges(self):
        payload = bytes(range(100))
        self.finished_file(data=payload)
        other = os.path.join(self.temp_dir.name, "new-downloads")
        os.mkdir(other)
        vdl.db_set_preferences({"download_dir": other})

        response = self.client.get("/api/file/test0001", headers={"Range": "bytes=10-19"})
        self.assertEqual(response.status_code, 206)
        self.assertEqual(response.data, payload[10:20])
        self.assertEqual(response.headers["Content-Type"], "video/mp4")
        response.close()

    def test_download_response_uses_the_stored_basename_as_an_attachment(self):
        payload = b"downloadable media"
        self.finished_file(name="saved video.mp4", data=payload)

        response = self.client.get("/api/file/test0001?download=1")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.data, payload)
        self.assertEqual(
            response.headers["Content-Disposition"],
            "attachment; filename=\"saved video.mp4\"",
        )
        response.close()

    def test_save_copy_uses_confirmed_unicode_name_and_preserves_stream_identity(self):
        payload = b"downloadable media"
        path = self.finished_file(name="storage_test0001.mp4", data=payload)
        vdl.db_update_download("test0001", display_filename="Readable.mp4",
                               requested_filename="Submitted")
        other = self.finished_file("other", name="other.mp4", data=b"other media")
        vdl.db_update_download("other", display_filename="Café am Fluss.mp4")

        with self.client.get("/api/file/test0001") as stream:
            result = self.client.post("/api/rename/test0001",
                                      json={"filename": "Café am Fluss.mkv"})
            self.assertEqual(result.status_code, 200)
            self.assertEqual(stream.data, payload)
            self.assertNotIn("storage_test0001", stream.headers["Content-Disposition"])

            with self.client.get("/api/file/test0001?download=1") as saved:
                self.assertEqual(saved.status_code, 200)
                self.assertEqual(saved.data, payload)
                self.assertEqual(saved.headers["ETag"], stream.headers["ETag"])
                encoded = quote("Café am Fluss.mp4")
                self.assertIn(f"filename*=UTF-8''{encoded}", saved.headers["Content-Disposition"])

        self.assertEqual(self.client.post("/api/remove/test0001").status_code, 200)
        self.assertFalse(os.path.exists(path))
        with open(other, "rb") as remaining:
            self.assertEqual(remaining.read(), b"other media")

    def test_supported_audio_and_video_extensions_have_stable_mime_types(self):
        cases = {
            "mp4": "video/mp4",
            "webm": "video/webm",
            "mkv": "video/x-matroska",
            "m4a": "audio/mp4",
            "mp3": "audio/mpeg",
            "opus": "audio/ogg; codecs=opus",
        }
        for index, (extension, expected) in enumerate(cases.items()):
            with self.subTest(extension=extension):
                download_id = f"mime{index}"
                self.finished_file(download_id, f"fixture.{extension}")
                response = self.client.get(f"/api/file/{download_id}")
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.headers["Content-Type"], expected)
                response.close()

    def test_non_finished_and_missing_files_are_not_playable(self):
        self.insert("active01")
        self.assertEqual(self.client.get("/api/file/active01").status_code, 404)
        self.finished_file("gone0001", "gone.mp4")
        os.remove(vdl.db_get_download("gone0001")["filename"])
        self.assertEqual(self.client.get("/api/file/gone0001").status_code, 404)

    def test_symlink_cannot_escape_the_stored_directory_allow_list(self):
        outside = os.path.join(self.temp_dir.name, "outside.mp4")
        with open(outside, "wb") as output:
            output.write(b"outside")
        link = os.path.join(self.download_dir, "escape.mp4")
        os.symlink(outside, link)
        self.insert("escape01")
        vdl.db_update_download(
            "escape01", status="finished", filename=link, finished_at=1
        )
        self.assertEqual(self.client.get("/api/file/escape01").status_code, 403)

    def test_tampered_row_cannot_authorize_its_own_external_directory(self):
        external_dir = os.path.join(self.temp_dir.name, "external")
        os.mkdir(external_dir)
        external_path = os.path.join(external_dir, "private.mp4")
        with open(external_path, "wb") as output:
            output.write(b"outside the trusted download roots")
        self.insert("tampered")
        vdl.db_update_download(
            "tampered",
            status="finished",
            filename=external_path,
            finished_at=1,
        )

        response = self.client.get("/api/file/tampered")
        status_code = response.status_code
        response.close()
        self.assertEqual(status_code, 403)


if __name__ == "__main__":
    unittest.main()
