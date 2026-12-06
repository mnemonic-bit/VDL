import os
import queue
import resource
import shutil
import subprocess
import threading
import time
import unittest
from unittest import mock

import yt_dlp

import vdl
from download_bandwidth import _MediaResponse, govern_download
from download_watchdog import DownloadSpeedWindow
from tests.support.app_case import AppCase
from tests.support.fixture_server import FixtureHandler, fixture_server
from tests.support.media_factory import generate_media, require_media_tools, run, streams


class HoverPreviewMediaTest(AppCase):
    def setUp(self):
        require_media_tools(self)
        super().setUp()

    def test_trimmed_montage_decodes_only_the_existing_inner_excerpts(self):
        for duration in (16, 30):
            with self.subTest(duration=duration):
                source = os.path.join(self.download_dir, f'gradient-{duration}.mp4')
                legacy = os.path.join(self.download_dir, f'legacy-{duration}.mp4')
                trimmed = os.path.join(self.download_dir, f'trimmed-{duration}.mp4')
                run([
                    'ffmpeg', '-v', 'error', '-threads', '1', '-filter_threads', '1',
                    '-f', 'lavfi', '-i',
                    f"nullsrc=s=160x90:r=12,geq=lum='16+219*T/{duration}':cb=128:cr=128",
                    '-t', str(duration), '-c:v', 'libx264', '-threads', '1',
                    '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '12', '-y', source,
                ])
                old_count = duration // 30 + 3
                old_segments = [(5 + index * (duration - 12) / (old_count - 1), 2)
                                for index in range(old_count)]
                with mock.patch.object(vdl, '_preview_segments', return_value=old_segments):
                    self.assertTrue(vdl.generate_video_preview(source, legacy))
                self.assertTrue(vdl.generate_video_preview(source, trimmed))

                def excerpt_midpoints(path):
                    return subprocess.check_output([
                        'ffmpeg', '-v', 'error', '-i', path,
                        '-vf', 'select=eq(mod(n\\,24)\\,12),extractplanes=y,scale=1:1',
                        '-vsync', 'vfr', '-pix_fmt', 'gray', '-f', 'rawvideo', '-',
                    ])

                old_samples = excerpt_midpoints(legacy)
                samples = excerpt_midpoints(trimmed)
                self.assertEqual(len(old_samples), old_count)
                self.assertEqual(len(samples), old_count - 2)
                self.assertAlmostEqual(vdl.ffprobe_video_duration(trimmed),
                                       2 * (old_count - 2), delta=0.1)
                for actual, expected in zip(samples, old_samples[1:-1]):
                    # Compare decoded source content, allowing codec rounding;
                    # re-spacing or retaining either endpoint changes this ramp.
                    self.assertAlmostEqual(actual, expected, delta=2)

    def test_short_source_keeps_the_static_fallback_without_an_empty_montage(self):
        source = os.path.join(self.download_dir, 'short.mp4')
        preview = os.path.join(self.download_dir, 'short-preview.mp4')
        run([
            'ffmpeg', '-v', 'error', '-f', 'lavfi', '-i',
            'color=c=blue:s=160x90:r=12:d=12', '-c:v', 'libx264',
            '-threads', '1', '-pix_fmt', 'yuv420p', '-y', source,
        ])
        self.assertFalse(vdl.generate_video_preview(source, preview))
        self.assertFalse(os.path.exists(preview))

    def test_long_montages_encode_within_timeout_and_keep_chronological_excerpts(self):
        for duration, picture in (
            (600, "nullsrc=s=160x90:r=2,geq=lum='16+219*T/600':cb=128:cr=128"),
            (7200, 'color=c=blue:s=640x360:r=1'),
        ):
            with self.subTest(duration=duration):
                source = os.path.join(self.download_dir, f'source-{duration}.mp4')
                preview = os.path.join(self.download_dir, f'preview-{duration}.mp4')
                run([
                    'ffmpeg', '-v', 'error', '-threads', '1', '-filter_threads', '1',
                    '-f', 'lavfi', '-i', picture, '-t', str(duration),
                    '-c:v', 'libx264', '-threads', '1', '-preset', 'ultrafast',
                    '-pix_fmt', 'yuv420p', '-g', '2', '-y', source,
                ])
                started = time.monotonic()
                self.assertTrue(vdl.generate_video_preview(source, preview))
                elapsed = time.monotonic() - started
                self.assertLess(elapsed, 180)
                count = duration // 30 + 1
                self.assertAlmostEqual(vdl.ffprobe_video_duration(preview), 2 * count, delta=0.5)
                video, = streams(preview)
                self.assertEqual((video['codec_name'], video['pix_fmt']), ('h264', 'yuv420p'))
                self.assertEqual(video['r_frame_rate'], '12/1')
                self.assertLessEqual(video['level'], 30)
                self.assertLessEqual(video['width'], 480)
                run(['ffmpeg', '-v', 'error', '-i', preview, '-f', 'null', '-'])
                print(f'Preview {duration}s: {count} excerpts encoded in {elapsed:.2f}s; '
                      f'child peak RSS {resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss} KiB')
                if duration == 600:
                    # One decoded midpoint per excerpt reveals actual cut order,
                    # rather than merely checking the concat command text.
                    samples = subprocess.check_output([
                        'ffmpeg', '-v', 'error', '-i', preview,
                        '-vf', 'select=eq(mod(n\\,24)\\,12),extractplanes=y,scale=1:1',
                        '-vsync', 'vfr', '-pix_fmt', 'gray', '-f', 'rawvideo', '-',
                    ])
                    self.assertEqual(len(samples), count)
                    self.assertLess(samples[0], 20)
                    self.assertGreater(samples[-1], 225)
                    for index, value in enumerate(samples):
                        # Normalize away ffmpeg's platform-specific color-range
                        # conversion while retaining the source-time gradient.
                        position = (value - samples[0]) / (samples[-1] - samples[0])
                        self.assertAlmostEqual(position, index / (count - 1), delta=0.015)
                        if index:
                            self.assertGreater(value, samples[index - 1])


class RealMediaIntegrationTest(AppCase):
    def setUp(self):
        require_media_tools(self)
        super().setUp()
        self.media = generate_media(self.temp_dir.name)

    def download(self, url, selector, download_id, requested_filename=None):
        self.insert(download_id, url)
        vdl.db_update_download(download_id, requested_format=selector,
                               requested_filename=requested_filename)
        vdl.background_download(url, download_id)
        row = vdl.db_get_download(download_id)
        self.assertEqual(row["status"], "finished", row["progress"])
        return row

    def test_hls_unlimited_external_and_capped_native_downloads_keep_playable_media(self):
        manifest = os.path.join(self.temp_dir.name, 'fixture.m3u8')
        run([
            'ffmpeg', '-hide_banner', '-loglevel', 'error', '-y',
            '-i', self.media['combined'], '-c', 'copy',
            '-hls_time', '1', '-hls_list_size', '0', '-f', 'hls', manifest,
        ])
        with fixture_server(self.temp_dir.name) as server:
            for rate in ('0', '10', '50'):
                with self.subTest(rate=rate):
                    download_id = 'hls-rate-' + rate
                    vdl.db_set_preferences({'max_total_download_mbps': rate})
                    url = server.base_url + '/fixture.m3u8'
                    self.insert(download_id, url)
                    destination = os.path.join(self.download_dir, download_id + '.mp4')
                    with yt_dlp.YoutubeDL({
                        'quiet': True, 'noprogress': True,
                        'progress_hooks': [lambda data: vdl.progress_hook(data, download_id)],
                    }) as ydl:
                        govern_download(ydl, vdl._bandwidth, download_id)
                        success, _ = ydl.dl(destination, {
                            'url': url, 'protocol': 'm3u8', 'ext': 'mp4',
                            'is_live': False, 'id': download_id, 'title': 'fixture',
                        })
                    self.assertTrue(success)
                    actual = streams(destination)
                    self.assertTrue(any(stream['codec_type'] == 'video' for stream in actual))
                    self.assertTrue(any(stream['codec_type'] == 'audio' for stream in actual))
                    run(['ffmpeg', '-hide_banner', '-loglevel', 'error',
                         '-i', destination, '-f', 'null', '-'])

    def test_dash_merge_stored_path_playback_rename_and_removal(self):
        with fixture_server(self.temp_dir.name) as server:
            row = self.download(
                server.base_url + "/manifest.mpd",
                "bestvideo[height<=360][ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]",
                "dash0360",
            )
        actual = streams(row["filename"])
        self.assertTrue(any(item["codec_type"] == "video" and item["height"] == 360 for item in actual))
        self.assertTrue(any(item["codec_type"] == "audio" for item in actual))
        self.assertTrue(row["display_filename"].endswith(".mp4"))
        self.assertTrue(row["filename"].endswith("_dash0360.mp4"))

        playback = self.client.get("/api/file/dash0360", headers={"Range": "bytes=0-99"})
        self.assertEqual((playback.status_code, len(playback.data)), (206, 100))
        playback.close()
        renamed = self.client.post("/api/rename/dash0360", json={"filename": "renamed-dash"})
        self.assertEqual(renamed.status_code, 200)
        self.assertEqual(renamed.get_json()["filename"], "renamed-dash.mp4")
        self.assertEqual(vdl.db_get_download("dash0360")["filename"], row["filename"])
        self.assertTrue(os.path.isfile(row["filename"]))
        self.client.post("/api/remove/dash0360")
        self.assertFalse(os.path.exists(row["filename"]))

    def test_separate_stream_audio_selection_is_audio_only(self):
        with fixture_server(self.temp_dir.name) as server:
            row = self.download(server.base_url + "/manifest.mpd", "bestaudio/best", "dashaudio")
        self.assertTrue(streams(row["filename"]))
        self.assertTrue(all(item["codec_type"] == "audio" for item in streams(row["filename"])))

    def test_combined_source_audio_selection_extracts_audio(self):
        with fixture_server(self.temp_dir.name) as server:
            row = self.download(server.base_url + "/combined.mp4", "bestaudio/best",
                                "mp4audio", requested_filename="Café Audio")
        self.assertTrue(all(item["codec_type"] == "audio" for item in streams(row["filename"])))
        extension = os.path.splitext(row["filename"])[1]
        self.assertNotEqual(extension, ".mp4")
        self.assertEqual(row["display_filename"], "Café Audio" + extension)
        self.assertTrue(row["filename"].endswith("_mp4audio" + extension))

    def test_hover_preview_is_a_cached_silent_browser_mp4(self):
        media_path = os.path.join(self.download_dir, "preview-source.mp4")
        run([
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
            "-f", "lavfi", "-i", "testsrc=size=160x90:rate=12:duration=24",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast",
            media_path,
        ])
        self.insert("preview1")
        vdl.db_update_download(
            "preview1",
            status="finished",
            progress="100%",
            filename=media_path,
            output_dir=self.download_dir,
            filesize=os.path.getsize(media_path),
            finished_at=time.time(),
        )

        thumbnail = self.client.get("/api/thumbnail/preview1")
        self.assertEqual(thumbnail.status_code, 202)
        pending = self.client.get("/api/preview/preview1")
        self.assertEqual(pending.status_code, 202)
        commands = []
        native_run = vdl.subprocess.run

        def record(command, **kwargs):
            commands.append(command)
            return native_run(command, **kwargs)

        with mock.patch.object(vdl.subprocess, "run", side_effect=record):
            queue = vdl._get_asset_queue()
            self.assertTrue(queue.step())
            self.assertTrue(queue.step())

        thumbnail_path = vdl._thumbnail_path(vdl.db_get_download("preview1"))
        with open(thumbnail_path, "rb") as image:
            self.assertEqual(image.read(2), b"\xff\xd8")
        ffmpeg_commands = [command for command in commands if command[0] == "ffmpeg"]
        self.assertEqual(len(ffmpeg_commands), 2)
        for command in ffmpeg_commands:
            for flag in ("-filter_threads", "-filter_complex_threads"):
                self.assertEqual(command[command.index(flag) + 1], "1")
            self.assertEqual(command[command.index("-threads") + 1], "1")
        montage_command = next(command for command in ffmpeg_commands if "-filter_complex" in command)
        for index, argument in enumerate(montage_command):
            if argument == "-i":
                self.assertIn("-threads", montage_command[max(0, index - 8):index])

        first = self.client.get("/api/preview/preview1")
        self.assertEqual(first.status_code, 200)
        self.assertEqual(first.mimetype, "video/mp4")
        preview_identity = first.headers["ETag"]
        first.close()

        preview_path = vdl._preview_path(
            vdl.db_get_download("preview1"), self.download_dir
        )
        preview_streams = streams(preview_path)
        self.assertEqual(len(preview_streams), 1)
        self.assertEqual(preview_streams[0]["codec_type"], "video")
        self.assertEqual(preview_streams[0]["codec_name"], "h264")
        self.assertLessEqual(preview_streams[0]["level"], 30)
        self.assertLessEqual(preview_streams[0]["width"], 480)
        self.assertAlmostEqual(vdl.ffprobe_video_duration(preview_path), 2, delta=0.5)
        modified_at = os.path.getmtime(preview_path)

        renamed = self.client.post("/api/rename/preview1",
                                   json={"filename": "Renamed preview source"})
        self.assertEqual(renamed.status_code, 200)
        second = self.client.get("/api/preview/preview1")
        self.assertEqual(second.status_code, 200)
        self.assertEqual(second.headers["ETag"], preview_identity)
        self.assertEqual(os.path.getmtime(preview_path), modified_at)
        second.close()

    def test_stop_and_continue_uses_http_range(self):
        slow_dir = os.path.join(self.temp_dir.name, "slow")
        os.mkdir(slow_dir)
        shutil.copy2(self.media["combined"], os.path.join(slow_dir, "combined.mp4"))
        FixtureHandler.slow_chunk_delay = 0.04

        with fixture_server(self.temp_dir.name) as server:
            url = server.base_url + "/slow/combined.mp4"
            download_id = self.insert("resume01", url)
            worker = threading.Thread(target=vdl.background_download, args=(url, download_id))
            worker.start()
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                row = vdl.db_get_download(download_id)
                if row["status"] == "downloading" and row["progress"] != "0%":
                    break
                time.sleep(0.02)
            vdl.request_cancel(download_id)
            worker.join(10)
            self.assertEqual(vdl.db_get_download(download_id)["status"], "cancelled")

            vdl.db_update_download(download_id, status="starting", progress="0%")
            vdl.background_download(url, download_id)
            self.assertEqual(vdl.db_get_download(download_id)["status"], "finished")
        self.assertTrue(any(start > 0 for _path, start, _end in FixtureHandler.range_requests))

    def test_native_download_speed_updates_while_normal_progress_is_silent(self):
        # Hold a real HTTP transfer on either side of its first payload read so
        # the watchdog can publish before yt-dlp emits any transfer progress.
        with fixture_server(self.temp_dir.name) as server:
            for rate in ('0', '10'):
                with self.subTest(rate=rate):
                    download_id = self.insert('watchdog-' + rate, server.base_url + '/combined.mp4')
                    vdl.db_set_preferences({'max_total_download_mbps': rate})
                    ticks = queue.Queue()
                    received = queue.Queue()
                    reading = threading.Event()
                    allow_read = threading.Event()
                    allow_progress = threading.Event()
                    now = 0
                    original_read = _MediaResponse.read

                    def hold_first_read(response, size=-1):
                        if reading.is_set():
                            return original_read(response, size)
                        reading.set()
                        if not allow_read.wait(10):
                            raise TimeoutError('First media read was not released')
                        data = original_read(response, size)
                        received.put(len(data))
                        if not allow_progress.wait(10):
                            raise TimeoutError('Media progress was not released')
                        return data

                    def schedule(_delay, callback, window):
                        ticks.put((callback, window))
                        return mock.Mock()

                    def sample_at(seconds):
                        nonlocal now
                        now = seconds
                        callback, window = ticks.get(timeout=5)
                        callback(window)
                        rows = self.client.get('/api/current-downloads').get_json()
                        return next(row for row in rows if row['id'] == download_id)

                    with (mock.patch.object(_MediaResponse, 'read', hold_first_read),
                          mock.patch.object(vdl, 'DownloadSpeedWindow',
                                            side_effect=lambda *args, **kwargs: DownloadSpeedWindow(clock=lambda: now)),
                          mock.patch.object(vdl, '_schedule_download_speed_check', schedule)):
                        worker = threading.Thread(target=vdl.background_download,
                                                  args=(server.base_url + '/combined.mp4', download_id))
                        worker.start()
                        try:
                            self.assertTrue(reading.wait(5))
                            stream = self.authenticated_client().get('/api/events', buffered=False)
                            with stream:
                                messages = iter(stream.response)
                                self.assertEqual(next(messages), b'event: ready\ndata: {}\n\n')
                                row = sample_at(300)
                                self.assertEqual(row['measured_speed'], 0)
                                self.assertTrue(row['slow_download'])
                                self.assertEqual(
                                    next(messages).decode(),
                                    f'event: change\ndata: {{"reason": "update", "id": "{download_id}"}}\n\n',
                                )
                                allow_read.set()
                                count = received.get(timeout=5)
                                self.assertGreater(count, 0)
                                row = sample_at(310)
                                self.assertAlmostEqual(row['measured_speed'], count / 300)
                                self.assertTrue(row['slow_download'])
                        finally:
                            allow_read.set()
                            allow_progress.set()
                            worker.join(10)
                    self.assertFalse(worker.is_alive())
                    self.assertEqual(vdl.db_get_download(download_id)['status'], 'finished')

    def test_pause_and_start_resume_partial_http_transfer_in_the_same_attempt(self):
        slow_dir = os.path.join(self.temp_dir.name, 'slow')
        os.mkdir(slow_dir)
        shutil.copy2(self.media['combined'], os.path.join(slow_dir, 'combined.mp4'))
        FixtureHandler.slow_chunk_delay = 0.04

        with fixture_server(self.temp_dir.name) as server:
            download_id = self.insert('pause-range', server.base_url + '/slow/combined.mp4')
            vdl.enqueue_download(vdl.db_get_download(download_id)['url'], download_id)
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                row = vdl.db_get_download(download_id)
                if row['status'] == 'downloading' and row['downloaded_bytes']:
                    break
                time.sleep(0.02)
            self.assertEqual(row['status'], 'downloading')
            self.assertGreater(row['downloaded_bytes'], 0)
            with vdl.db() as conn:
                attempt_id = conn.execute('SELECT id FROM download_attempts WHERE work_id = ?',
                                          (download_id,)).fetchone()['id']

            self.assertEqual(self.client.post(f'/api/suspend/{download_id}').status_code, 202)
            self.wait_worker_stopped(download_id, timeout=10)
            self.assertEqual(vdl.db_get_download(download_id)['status'], 'paused')
            with vdl._worker_condition:
                self.assertNotIn(download_id, vdl._worker_hosts)
                self.assertFalse(any(job['id'] == download_id for job in vdl._worker_queue))

            self.assertEqual(self.client.post(f'/api/start/{download_id}').status_code, 202)
            self.wait_worker_stopped(download_id, timeout=10)
            finished = vdl.db_get_download(download_id)
            self.assertEqual(finished['status'], 'finished', finished['progress'])
            self.assertTrue(os.path.isfile(finished['filename']))
            with vdl.db() as conn:
                attempts = conn.execute('SELECT id, status FROM download_attempts WHERE work_id = ?',
                                        (download_id,)).fetchall()
            self.assertEqual([(item['id'], item['status']) for item in attempts], [(attempt_id, 'finished')])
        self.assertTrue(any(start > 0 for _path, start, _end in FixtureHandler.range_requests))


if __name__ == "__main__":
    unittest.main()
