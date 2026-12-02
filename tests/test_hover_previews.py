import json
import math
import os
import subprocess
import unittest
from unittest import mock

import vdl
from tests.support.app_case import AppCase


class HoverPreviewTest(AppCase):
    def test_hover_diagnostics_cover_only_completed_ranges_and_report_readiness_once(self):
        source = self.finished_file()
        entry = vdl.db_get_download('test0001')
        payload = b'0123456789' * 5000
        path = vdl._preview_path(entry)
        with open(path, 'wb') as preview:
            preview.write(payload)
        previous_version = vdl._PREVIEW_CACHE_VERSION - 1
        previous_path = vdl._preview_path(entry, version=previous_version)
        with open(previous_path, 'wb') as preview:
            preview.write(payload)
        assets = vdl._get_asset_queue()
        with vdl._db_lock, vdl.db() as conn:
            identity = assets.maintenance.add_delivery(
                conn, entry, assets._identity(source), vdl._PREVIEW_CACHE_VERSION, path,
            )
            previous_identity = assets.maintenance.add_delivery(
                conn, entry, assets._identity(source), previous_version, previous_path,
            )
        self.assertEqual(self.client.post('/api/preferences', json={'log_level': 'debug'}).status_code, 200)
        route = '/api/media-diagnostics/preview/test0001'
        interaction = 'b' * 32
        channel = 'hover-tab'
        diagnostic = {'channel': channel, 'interaction_id': interaction, 'revision': 1}
        url = f'/api/preview/test0001?asset={identity}&media_channel={channel}'

        def event_types():
            return [row['event_type'] for row in reversed(
                self.client.get('/api/system/logs?severity=debug').json['items']
            ) if row['data']['interaction_id'] == interaction]

        self.assertEqual(self.client.post(route, json=dict(diagnostic, action='start')).status_code, 202)
        self.assertEqual(self.client.post(route, json=dict(diagnostic, action='start')).status_code, 202)
        self.assertEqual(event_types(), ['hover_requested_preview'])
        with self.client.get(url, headers={'Range': 'bytes=30000-49999'}, buffered=False) as aborted:
            self.assertEqual(aborted.status_code, 206)
        for start, stop in ((0, 14999), (10000, 29999)):
            with self.client.get(url, headers={'Range': f'bytes={start}-{stop}'}) as response:
                self.assertEqual(response.data, payload[start:stop + 1])
        previous_url = f'/api/preview/test0001?asset={previous_identity}&media_channel={channel}'
        with self.client.get(previous_url, headers={'Range': 'bytes=30000-49999'}) as previous:
            self.assertEqual(previous.data, payload[30000:])
        self.assertEqual(event_types(), ['hover_requested_preview'])

        for _ in range(2):
            self.assertEqual(self.client.post(route, json=dict(diagnostic, action='ready')).status_code, 202)
        self.assertEqual(event_types(), ['hover_requested_preview', 'preview_ready_to_play'])
        with self.client.get(url, headers={'Range': 'bytes=30000-49999'}) as response:
            self.assertEqual(response.data, payload[30000:])
            etag = response.headers['ETag']
        with self.client.get(url) as repeated:
            self.assertEqual(repeated.data, payload)
        self.assertEqual(event_types(), ['hover_requested_preview', 'preview_ready_to_play',
                                         'preview_fully_transmitted'])

        interaction = 'c' * 32
        cached_diagnostic = dict(diagnostic, interaction_id=interaction, revision=2)
        self.assertEqual(self.client.post(route, json=dict(cached_diagnostic, action='start')).status_code, 202)
        self.assertEqual(self.client.post(route, json=dict(diagnostic, action='start')).status_code, 204)
        with self.client.get(url, headers={'If-None-Match': etag}) as cached:
            self.assertEqual(cached.status_code, 304)
            self.assertEqual(cached.data, b'')
        self.assertEqual(self.client.post(route, json=dict(cached_diagnostic, action='ready')).status_code, 202)
        self.assertEqual(event_types(), ['hover_requested_preview', 'preview_ready_to_play'])

    def test_legacy_row_keeps_preview_beside_stored_media(self):
        media_path = self.finished_file()
        other_directory = os.path.join(self.temp_dir.name, "new-downloads")
        os.mkdir(other_directory)

        preview_path = vdl._preview_path(
            {"id": "test0001", "filename": media_path, "output_dir": None},
            other_directory,
        )

        self.assertEqual(
            preview_path,
            os.path.join(self.download_dir, ".vdl_test0001.preview-v6.mp4"),
        )

    def test_preview_segments_remove_only_outer_excerpts(self):
        for duration in (0, 9.999, 10, 10.001, 12, 15.999):
            with self.subTest(duration=duration):
                self.assertEqual(vdl._preview_segments(duration), [])

        examples = {
            16: [7],
            19: [8.5],
            29: [13.5],
            30: [11, 17],
            31: [34 / 3, 53 / 3],
            59: [62 / 3, 109 / 3],
            60: [17, 29, 41],
        }
        for duration, expected in examples.items():
            with self.subTest(duration=duration):
                segments = vdl._preview_segments(duration)
                self.assertEqual(len(segments), len(expected))
                for (start, length), expected_start in zip(segments, expected):
                    self.assertAlmostEqual(start, expected_start)
                    self.assertEqual(length, 2)

        durations = [16.001, 63.125, 600, 3600, 7200, 86400]
        for multiple in (30, 60, 90, 600, 7200):
            durations.extend((multiple - 0.001, multiple, multiple + 0.001))
        for duration in durations:
            with self.subTest(duration=duration):
                old_count = math.floor(duration / 30) + 3
                spacing = (duration - 12) / (old_count - 1)
                old_segments = [(5 + index * spacing, 2) for index in range(old_count)]
                segments = vdl._preview_segments(duration)
                self.assertEqual(len(segments), math.floor(duration / 30) + 1)
                self.assertEqual(segments, old_segments[1:-1])
                rounded_intervals = []
                for (start, length), (following, _) in zip(segments, segments[1:]):
                    self.assertGreater(following, start)
                    self.assertGreaterEqual(following + 1e-9, start + length)
                    self.assertAlmostEqual(following - start, spacing)
                    self.assertLessEqual(following - start, 30)
                    rounded_intervals.append(round(following, 3) - round(start, 3))
                if rounded_intervals:
                    self.assertLessEqual(max(rounded_intervals) - min(rounded_intervals), 0.001 + 1e-9)

    def test_no_inner_excerpts_keeps_static_thumbnail_without_encoding(self):
        for duration in (9.999, 10, 10.001, 12, 15.999):
            with self.subTest(duration=duration):
                with mock.patch.object(vdl, 'ffprobe_video_duration', return_value=duration), \
                        mock.patch.object(vdl.subprocess, 'run') as encoder:
                    self.assertFalse(vdl.generate_video_preview('movie.mp4', 'preview.mp4'))
                encoder.assert_not_called()

    def test_invalid_duration_keeps_preview_unavailable(self):
        for duration in (None, float('nan'), float('inf'), -float('inf'), -1, 'invalid'):
            with self.subTest(duration=duration):
                with mock.patch.object(vdl, 'ffprobe_video_duration', return_value=duration), \
                        mock.patch.object(vdl.subprocess, 'run') as encoder:
                    self.assertFalse(vdl.generate_video_preview('movie.mp4', 'preview.mp4'))
                encoder.assert_not_called()

    def test_ffprobe_duration_requires_a_finite_video_stream(self):
        valid = subprocess.CompletedProcess(
            [], 0,
            stdout=json.dumps({
                "streams": [{"duration": "59"}],
                "format": {"duration": "63.25"},
            }),
        )
        with mock.patch.object(vdl.subprocess, "run", return_value=valid) as run:
            self.assertEqual(vdl.ffprobe_video_duration("movie.mp4"), 63.25)
        self.assertIn("stream=duration:format=duration", run.call_args.args[0])

        stream_duration = subprocess.CompletedProcess(
            [], 0,
            stdout=json.dumps({
                "streams": [{"duration": "42"}],
                "format": {"duration": "nan"},
            }),
        )
        with mock.patch.object(vdl.subprocess, "run", return_value=stream_duration):
            self.assertEqual(vdl.ffprobe_video_duration("movie.mp4"), 42)

        invalid_results = [
            subprocess.CompletedProcess([], 1, stdout="{}"),
            subprocess.CompletedProcess([], 0, stdout="not json"),
            subprocess.CompletedProcess(
                [], 0, stdout=json.dumps({"streams": [], "format": {"duration": "10"}})
            ),
            subprocess.CompletedProcess(
                [], 0, stdout=json.dumps({"streams": [{}], "format": {"duration": "nan"}})
            ),
        ]
        for result in invalid_results:
            with self.subTest(stdout=result.stdout, returncode=result.returncode):
                with mock.patch.object(vdl.subprocess, "run", return_value=result):
                    self.assertIsNone(vdl.ffprobe_video_duration("movie.mp4"))

    def test_generator_builds_a_duration_scaled_browser_mp4_atomically(self):
        media_path = self.finished_file()
        entry = vdl.db_get_download("test0001")
        preview_path = vdl._preview_path(entry, self.download_dir)
        commands = []

        def encode(command, **_kwargs):
            commands.append(command)
            with open(command[-1], "wb") as preview:
                preview.write(b"preview")
            return subprocess.CompletedProcess(command, 0)

        with mock.patch.object(vdl, "ffprobe_video_duration", return_value=600), \
                mock.patch.object(vdl.subprocess, "run", side_effect=encode):
            self.assertTrue(vdl.generate_video_preview(media_path, preview_path))

        self.assertTrue(os.path.isfile(preview_path))
        command = commands[0]
        self.assertEqual(command.count("-i"), 21)
        self.assertEqual(
            [command[index + 1] for index, value in enumerate(command) if value == "-ss"],
            [f'{5 + index * (588 / 22):.3f}' for index in range(1, 22)],
        )
        self.assertEqual(
            [command[index + 1] for index, value in enumerate(command) if value == '-t'],
            ['2.000'] * 21,
        )
        filters = command[command.index('-filter_complex') + 1]
        self.assertIn(''.join(f'[v{index}]' for index in range(21))
                      + 'concat=n=21:v=1:a=0[outv]', filters)
        self.assertEqual(command[command.index("-c:v") + 1], "libx264")
        self.assertEqual(command[command.index("-r") + 1], "12")
        self.assertEqual(command[command.index("-pix_fmt") + 1], "yuv420p")
        self.assertIn("+faststart", command)

    def test_generator_failure_removes_its_temporary_file(self):
        media_path = self.finished_file()
        entry = vdl.db_get_download("test0001")
        preview_path = vdl._preview_path(entry, self.download_dir)

        def fail(command, **_kwargs):
            with open(command[-1], "wb") as preview:
                preview.write(b"partial")
            return subprocess.CompletedProcess(command, 1)

        with mock.patch.object(vdl, "ffprobe_video_duration", return_value=30), \
                mock.patch.object(vdl.subprocess, "run", side_effect=fail):
            self.assertFalse(vdl.generate_video_preview(media_path, preview_path))

        self.assertFalse(os.path.exists(preview_path))
        self.assertFalse(any(
            name.startswith(os.path.basename(preview_path) + ".")
            for name in os.listdir(self.download_dir)
        ))

    def test_successful_encoder_with_invalid_output_keeps_previous_preview(self):
        self.finished_file()
        entry = vdl.db_get_download('test0001')
        destination = vdl._preview_path(entry)
        with open(destination, 'wb') as output:
            output.write(b'previous valid preview')

        def encode(command, **_kwargs):
            with open(command[-1], 'wb') as output:
                output.write(b'invalid completed output')
            return subprocess.CompletedProcess(command, 0)

        with mock.patch.object(vdl, 'ffprobe_video_duration', side_effect=[30, None]), \
                mock.patch.object(vdl.subprocess, 'run', side_effect=encode):
            self.assertFalse(vdl.generate_video_preview(entry['filename'], destination))
        with open(destination, 'rb') as output:
            self.assertEqual(output.read(), b'previous valid preview')

    def test_preview_endpoint_generates_once_caches_and_supports_ranges(self):
        self.finished_file()
        stale_path = os.path.join(
            self.download_dir, ".vdl_test0001.preview-v2.mp4"
        )
        with open(stale_path, "wb") as stale_preview:
            stale_preview.write(b"edge-inclusive-preview")

        def generate(_source, destination, **_kwargs):
            with open(destination, "wb") as preview:
                preview.write(b"0123456789")
            return True

        with mock.patch.object(vdl, "generate_video_preview", side_effect=generate) as generator:
            self.assertEqual(self.client.get("/api/preview/test0001").status_code, 202)
            generator.assert_not_called()
            with mock.patch.object(vdl, 'generate_video_thumbnail', return_value=False):
                self.assertTrue(vdl._get_asset_queue().step())
                self.assertTrue(vdl._get_asset_queue().step())
            first = self.client.get("/api/preview/test0001")
            second = self.client.get(
                "/api/preview/test0001", headers={"Range": "bytes=2-5"}
            )

        self.assertEqual(first.status_code, 200)
        self.assertEqual(first.mimetype, "video/mp4")
        self.assertEqual(first.data, b"0123456789")
        self.assertEqual(second.status_code, 206)
        self.assertEqual(second.data, b"2345")
        generator.assert_called_once()
        first.close()
        second.close()

    def test_existing_library_item_regenerates_v5_montage_and_publishes_readiness(self):
        self.finished_file()
        entry = vdl.db_get_download('test0001')
        stale_path = os.path.join(self.download_dir, '.vdl_test0001.preview-v5.mp4')
        thumbnail_path = vdl._thumbnail_path(entry)
        for path in (stale_path, thumbnail_path):
            with open(path, 'wb') as asset:
                asset.write(b'cached-v5-era-asset')
        queue = vdl._get_asset_queue()
        with vdl._db_lock, vdl.db() as connection:
            connection.execute(
                "INSERT INTO generated_assets(download_id,kind,version,source,state) "
                "VALUES ('test0001','montage',5,?,'ready')",
                (queue._identity(entry['filename']),),
            )
        readiness = self.client.get('/api/library').get_json()[0]['assets']
        self.assertEqual((readiness['thumbnail'], readiness['montage']), ('ready', 'ready'))
        self.assertTrue(readiness['montage_delivery']['available'])
        self.assertFalse(readiness['montage_delivery']['current'])

        def generate(_source, destination, **_kwargs):
            with open(destination, 'wb') as preview:
                preview.write(b'current-montage')
            return True

        with mock.patch.object(vdl, 'generate_video_preview', side_effect=generate) as generator, \
                mock.patch.object(vdl, 'generate_video_thumbnail') as thumbnail, \
                mock.patch.object(vdl.event_bus, 'publish') as publish:
            pending = self.client.post('/api/preview/test0001/demand')
            self.assertEqual(pending.get_json()['assets']['test0001']['montage'], 'queued')
            self.assertTrue(queue.step())
            publish.assert_any_call('assets', {'ids': ['test0001']})
            readiness = self.client.get('/api/library').get_json()[0]['assets']
            self.assertEqual((readiness['thumbnail'], readiness['montage']), ('ready', 'ready'))
            self.assertTrue(readiness['montage_delivery']['current'])
            for _ in range(2):
                response = self.client.get('/api/preview/test0001?v=6')
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.data, b'current-montage')
                response.close()
            self.assertFalse(queue.step())
        generator.assert_called_once()
        thumbnail.assert_not_called()
        self.assertEqual(vdl.db_get_download('test0001')['view_count'], 0)
        self.assertEqual(vdl.db_get_download('test0001')['preview_version'],
                         vdl._PREVIEW_CACHE_VERSION)

    def test_preview_endpoint_rejects_missing_non_video_and_external_media(self):
        self.insert("active01")
        self.assertEqual(self.client.get("/api/preview/active01").status_code, 404)

        self.finished_file()
        with mock.patch.object(vdl, "generate_video_preview") as generator:
            self.assertEqual(self.client.get("/api/preview/test0001").status_code, 202)
            generator.assert_not_called()

        external_dir = os.path.join(self.temp_dir.name, "external")
        os.mkdir(external_dir)
        external_path = os.path.join(external_dir, "private.mp4")
        with open(external_path, "wb") as media:
            media.write(b"outside")
        self.insert("tampered")
        vdl.db_update_download(
            "tampered",
            status="finished",
            filename=external_path,
            finished_at=1,
        )
        with mock.patch.object(vdl, "generate_video_preview") as generator:
            response = self.client.get("/api/preview/tampered")
        self.assertEqual(response.status_code, 403)
        generator.assert_not_called()

    def test_remove_deletes_hover_preview_with_media(self):
        media_path = self.finished_file()
        entry = vdl.db_get_download("test0001")
        preview_path = vdl._preview_path(entry, self.download_dir)
        with open(preview_path, "wb") as preview:
            preview.write(b"preview")

        response = self.client.post("/api/remove/test0001")

        self.assertEqual(response.status_code, 200)
        self.assertFalse(os.path.exists(media_path))
        self.assertFalse(os.path.exists(preview_path))


if __name__ == "__main__":
    unittest.main()
