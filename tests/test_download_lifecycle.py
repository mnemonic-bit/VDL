import threading
import time
import unittest
from pathlib import Path
from unittest import mock

import vdl
from download_watchdog import DownloadSpeedWindow
from tests.support.app_case import AppCase
from tests.support.fake_ytdlp import FakeYoutubeDL


class DownloadLifecycleTest(AppCase):
    def test_current_download_speed_is_per_transfer_and_resets_after_pause(self):
        first_id = self.insert('watchdog-1')
        second_id = self.insert('watchdog-2')
        first = vdl._MediaTransferWatchdog(first_id)
        second = vdl._MediaTransferWatchdog(second_id)
        self.addCleanup(first.stop)
        self.addCleanup(second.stop)
        now = 0

        def speed(download_id):
            rows = {row['id']: row for row in self.client.get('/api/current-downloads').json}
            entry = rows[download_id]
            return entry['measured_speed'], entry['slow_download']

        def progress(download_id, instantaneous):
            vdl.progress_hook({
                'status': 'downloading', 'downloaded_bytes': 40000, 'speed': instantaneous,
            }, download_id)

        with (
            mock.patch.object(vdl, 'DownloadSpeedWindow', side_effect=lambda **_: DownloadSpeedWindow(clock=lambda: now)),
            mock.patch.object(vdl, '_schedule_download_speed_check') as schedule,
        ):
            self.assertEqual(speed(first_id), (None, False))
            first.start()
            second.start()
            self.assertEqual(schedule.call_args.args[0], 10)
            former_window = first.window
            first.record_bytes(240)
            second.record_bytes(20480)
            progress(first_id, 200000)
            progress(second_id, 3)
            now = 10
            first.check(former_window)
            second.check(second.window)
            self.assertEqual(speed(first_id), (24, False))
            self.assertEqual(speed(second_id), (2048, False))

            now = 300
            first.check(former_window)
            self.assertEqual(speed(first_id), (0.8, True))
            vdl.request_pause(first_id)
            self.addCleanup(vdl.clear_pause, first_id)
            self.assertEqual(speed(first_id), (None, False))
            schedule.return_value.cancel.assert_called()
            vdl.clear_pause(first_id)
            resumed_window = first.window
            self.assertIsNot(resumed_window, former_window)

            now = 310
            first.check(former_window)
            self.assertEqual(speed(first_id), (None, False))
            first.check(resumed_window)
            self.assertEqual(speed(first_id), (0, False))
            first.stop(final=True)
            first.start()
            self.assertEqual(speed(first_id), (None, False))
            first.check(resumed_window)
            self.assertEqual(speed(first_id), (None, False))

    def test_resume_adopts_legacy_partial_from_original_directory(self):
        download_id = self.insert('legacy-resume')
        part = Path(self.download_dir, f'fixture_{download_id}.mp4.part')
        part.write_bytes(b'legacy partial')
        claimed = Path(self.download_dir, f'fixture_{download_id}.f1.mp4')
        claimed.write_bytes(b'another entry')
        self.insert('partial-alias')
        vdl.db_update_download('partial-alias', status='finished', filename=str(claimed))
        inode = part.stat().st_ino
        vdl.db_update_download(download_id, status='cancelled', output_dir=self.download_dir)
        other_dir = str(Path(self.temp_dir.name, 'other'))
        vdl.db_set_preferences({'download_dir': other_dir})
        test = self

        class ResumingYoutubeDL(FakeYoutubeDL):
            def download(self, urls):
                staged = Path(self.options['outtmpl']
                              .replace('%(title)s', 'fixture')
                              .replace('%(ext)s', 'mp4') + '.part')
                test.assertTrue(self.options['continuedl'])
                test.assertEqual(staged.read_bytes(), b'legacy partial')
                test.assertEqual(staged.stat().st_ino, inode)
                staged.unlink()
                super().download(urls)

        with (
            mock.patch.object(vdl.yt_dlp, 'YoutubeDL', ResumingYoutubeDL),
            mock.patch.object(vdl, 'ffprobe_resolution', return_value='360p'),
            self.start_immediately(),
        ):
            response = self.client.post(f'/api/resume/{download_id}')
        self.assertEqual(response.status_code, 200)
        row = vdl.db_get_download(download_id)
        self.assertEqual(row['status'], 'finished')
        self.assertEqual(Path(row['filename']).parent, Path(self.download_dir))
        self.assertFalse(part.exists())
        self.assertEqual(claimed.read_bytes(), b'another entry')

    def test_restart_reuses_precommit_hardlink_and_removes_staged_alias(self):
        download_id = self.insert('linked-restart')
        vdl.db_update_download(download_id, output_dir=self.download_dir)
        work_dir = vdl._prepare_download_work_dir(vdl.db_get_download(download_id), self.download_dir, download_id)
        staged = Path(work_dir, f'fixture_{download_id}.mp4')
        staged.write_bytes(b'fixture-media')
        vdl.db_update_download(download_id, status='downloading', filename=str(staged))
        destination, _ = vdl._publish_download_file(str(staged), self.download_dir, download_id)
        inode = Path(destination).stat().st_ino
        vdl.init_db()
        self.assertEqual(vdl.db_get_download(download_id)['status'], 'interrupted')
        with (
            mock.patch.object(vdl.yt_dlp, 'YoutubeDL', FakeYoutubeDL),
            mock.patch.object(vdl, 'ffprobe_resolution', return_value='360p'),
            self.start_immediately(),
        ):
            response = self.client.post(f'/api/resume/{download_id}')
        self.assertEqual(response.status_code, 200)
        row = vdl.db_get_download(download_id)
        self.assertEqual((row['status'], row['filename']), ('finished', destination))
        self.assertEqual(Path(destination).stat().st_ino, inode)
        self.assertFalse(staged.exists())

    def test_url_publication_queues_only_thumbnail_without_extraction(self):
        FakeYoutubeDL.reset()
        download_id = self.insert('queued-url')
        with mock.patch.object(vdl.yt_dlp, 'YoutubeDL', FakeYoutubeDL), \
                mock.patch.object(vdl, 'ffprobe_resolution', return_value='360p'), \
                mock.patch.object(vdl, 'generate_video_thumbnail') as thumbnail, \
                mock.patch.object(vdl, 'generate_video_preview') as montage:
            vdl.background_download('https://fixture.invalid/video', download_id)
        thumbnail.assert_not_called()
        montage.assert_not_called()
        self.assertEqual(vdl.db_get_download(download_id)['status'], 'finished')
        self.assertEqual(vdl._active_worker_count, 0)
        with vdl.db() as conn:
            rows = conn.execute('SELECT kind,state FROM generated_assets WHERE download_id=? '
                                'ORDER BY sequence', (download_id,)).fetchall()
        self.assertEqual([(row['kind'], row['state']) for row in rows],
                         [('thumbnail', 'queued')])

    def test_unknown_size_progress_exposes_live_metadata_and_indeterminate_state(self):
        download_id = self.insert("unknown1")

        vdl.progress_hook({
            "status": "downloading",
            "downloaded_bytes": 4096,
            "speed": 1024,
            "info_dict": {
                "title": "Unknown length fixture",
                "height": 720,
            },
        }, download_id)

        row = vdl.db_list_downloads()[0]
        self.assertEqual(row["status"], "downloading")
        self.assertEqual(row["progress"], "Downloading")
        self.assertEqual(row["title"], "Unknown length fixture")
        self.assertEqual(row["resolution"], "720p")
        self.assertEqual(row["speed"], 1024.0)
        self.assertIsNone(row["filesize"])
        self.assertEqual(row["downloaded_bytes"], 4096)
        self.assertIsNone(row["total_bytes"])

    def test_changing_size_estimates_are_smoothed(self):
        download_id = self.insert("estimate1")
        mib = 1024 * 1024
        observed_sizes = []
        observed_progress = []

        for estimate in (800, 806, 794, 805, 796):
            vdl.progress_hook({
                "status": "downloading",
                "downloaded_bytes": 400 * mib,
                "total_bytes_estimate": estimate * mib,
                "info_dict": {},
            }, download_id)

            row = vdl.db_list_downloads()[0]
            observed_sizes.append(row["filesize"])
            observed_progress.append(float(row["progress"].rstrip("%")))
            self.assertEqual(row["downloaded_bytes"], 400 * mib)
            self.assertEqual(row["total_bytes"], row["filesize"])

        self.assertEqual(observed_sizes, [800 * mib] * 5)
        self.assertEqual(observed_progress, [50.0] * 5)

        for _ in range(30):
            vdl.progress_hook({
                "status": "downloading",
                "downloaded_bytes": 400 * mib,
                "total_bytes_estimate": 820 * mib,
                "info_dict": {},
            }, download_id)
            row = vdl.db_list_downloads()[0]
            observed_sizes.append(row["filesize"])
            observed_progress.append(float(row["progress"].rstrip("%")))

        self.assertGreater(observed_sizes[-1], 815 * mib)
        self.assertLessEqual(observed_sizes[-1], 820 * mib)
        self.assertLess(len(set(observed_sizes)), 10)
        self.assertEqual(observed_progress, sorted(observed_progress))

    def test_exact_size_drives_determinate_progress(self):
        download_id = self.insert("exact001")

        vdl.progress_hook({
            "status": "downloading",
            "downloaded_bytes": 400,
            "total_bytes": 800,
            "total_bytes_estimate": 725,
            "info_dict": {},
        }, download_id)

        row = vdl.db_list_downloads()[0]
        self.assertEqual(row["progress"], "50.0%")
        self.assertEqual(row["filesize"], 800)
        self.assertEqual(row["downloaded_bytes"], 400)
        self.assertEqual(row["total_bytes"], 800)

    def test_unknown_size_clears_a_stale_persisted_total(self):
        download_id = self.insert("stale-total")
        vdl.progress_hook({
            "status": "downloading",
            "downloaded_bytes": 400,
            "total_bytes": 800,
            "info_dict": {},
        }, download_id)
        vdl.progress_hook({
            "status": "downloading",
            "downloaded_bytes": 450,
            "info_dict": {},
        }, download_id)

        row = vdl.db_list_downloads()[0]
        self.assertEqual(row["downloaded_bytes"], 450)
        self.assertIsNone(row["total_bytes"])

    def test_pause_preserves_the_latest_persisted_byte_counts(self):
        download_id = self.insert("pause-bytes")
        vdl.progress_hook({
            "status": "downloading",
            "downloaded_bytes": 4,
            "total_bytes": 10,
            "info_dict": {},
        }, download_id)
        vdl.request_pause(download_id)
        progress = threading.Thread(
            target=vdl.progress_hook,
            args=({
                "status": "downloading",
                "downloaded_bytes": 5,
                "total_bytes": 10,
                "info_dict": {},
            }, download_id),
        )
        progress.start()

        deadline = time.monotonic() + 1
        while time.monotonic() < deadline:
            row = vdl.db_get_download(download_id)
            if row["status"] == "paused":
                break
            time.sleep(0.01)
        self.assertEqual(row["status"], "paused")
        self.assertEqual((row["downloaded_bytes"], row["total_bytes"]), (4, 10))

        vdl.clear_pause(download_id)
        progress.join(1)
        self.assertFalse(progress.is_alive())
        row = vdl.db_get_download(download_id)
        self.assertEqual((row["downloaded_bytes"], row["total_bytes"]), (5, 10))

    def test_changing_eta_estimates_are_smoothed_around_completion_time(self):
        download_id = self.insert("eta00001")
        sample_times = list(range(1000, 1035))
        raw_etas = [120, 128, 116, 125, 114]
        raw_etas.extend(1160 - now for now in sample_times[5:])
        observed = []

        with mock.patch.object(vdl.time, "monotonic", side_effect=sample_times):
            for index, eta in enumerate(raw_etas):
                vdl.progress_hook({
                    "status": "downloading",
                    "downloaded_bytes": 400 + index,
                    "total_bytes": 800,
                    "eta": eta,
                    "info_dict": {},
                }, download_id)
                observed.append(vdl.db_get_download(download_id)["eta"])

        self.assertEqual(observed[:5], [120, 119, 118, 117, 116])
        self.assertLessEqual(
            max(current - previous for previous, current in zip(observed, observed[1:])),
            10,
        )
        self.assertLessEqual(abs(observed[-1] - raw_etas[-1]), 10)

    def test_post_pause_eta_ignores_a_multi_day_startup_outlier(self):
        download_id = self.insert("eta-pause")
        clock = [1000.0]

        def send_progress(eta, downloaded):
            vdl.progress_hook({
                "status": "downloading",
                "downloaded_bytes": downloaded,
                "total_bytes": 800,
                "eta": eta,
                "info_dict": {},
            }, download_id)

        with mock.patch.object(vdl.time, "monotonic", side_effect=lambda: clock[0]):
            send_progress(300, 400)
            vdl.request_pause(download_id)
            clock[0] += 1
            with mock.patch.object(
                vdl.time,
                "sleep",
                side_effect=lambda _seconds: vdl.clear_pause(download_id),
            ):
                send_progress(299, 401)

            clock[0] += 1
            send_progress(7 * 24 * 60 * 60, 402)
            self.assertLess(vdl.db_get_download(download_id)["eta"], 3600)

            for downloaded in range(403, 413):
                clock[0] += 1
                send_progress(1300 - clock[0], downloaded)

        self.assertLessEqual(vdl.db_get_download(download_id)["eta"], 300)

    def test_continued_worker_seeds_eta_from_persisted_value(self):
        download_id = self.insert("eta-seed")
        vdl.db_update_download(download_id, eta=300)

        with (
            mock.patch.object(vdl.yt_dlp, "YoutubeDL", FakeYoutubeDL),
            mock.patch.object(vdl, "ffprobe_resolution", return_value="360p"),
            mock.patch.object(vdl, "_seed_eta_estimate") as seed_eta,
        ):
            vdl.background_download("https://fixture.invalid/video", download_id)

        seed_eta.assert_called_once_with(download_id, 300)
        self.assertEqual(vdl.db_get_download(download_id)["status"], "finished")

    def test_pause_is_recorded_once_and_progress_continues_after_unpause(self):
        download_id = self.insert()
        vdl.request_pause(download_id)
        real_update = vdl.db_update_download
        statuses = []

        def record_update(*args, **kwargs):
            statuses.append(kwargs.get("status"))
            return real_update(*args, **kwargs)

        with (
            mock.patch.object(vdl, "db_update_download", side_effect=record_update),
            mock.patch.object(vdl.time, "sleep", side_effect=lambda _seconds: vdl.clear_pause(download_id)),
        ):
            vdl.progress_hook({
                "status": "downloading",
                "downloaded_bytes": 5,
                "total_bytes": 10,
                "info_dict": {},
            }, download_id)
        self.assertEqual(statuses.count("paused"), 1)
        self.assertEqual(vdl.db_get_download(download_id)["status"], "downloading")

    def test_cancel_wakes_and_overrides_pause(self):
        download_id = self.insert()
        vdl.request_pause(download_id)
        vdl.request_cancel(download_id)
        self.assertFalse(vdl.is_pause_requested(download_id))
        with self.assertRaises(vdl.DownloadCancelled):
            vdl.progress_hook({"status": "downloading"}, download_id)

    def test_resume_accepts_only_resumable_rows_and_keeps_the_id(self):
        download_id = self.insert()
        vdl.db_update_download(download_id, status="cancelled")
        calls = []
        with (
            mock.patch.object(vdl, "background_download", side_effect=lambda *args: calls.append(args)),
            self.start_immediately(),
        ):
            response = self.client.post(f"/api/resume/{download_id}")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["id"], download_id)
        self.assertEqual(calls, [("https://fixture.invalid/video", download_id)])
        self.assertEqual(vdl.db_get_download(download_id)["status"], "starting")
        self.assertEqual(self.client.post(f"/api/resume/{download_id}").status_code, 409)

    def test_transition_endpoints_reject_unknown_or_incompatible_states(self):
        self.assertEqual(self.client.post("/api/pause/missing1").status_code, 404)
        self.assertEqual(self.client.post("/api/unpause/missing1").status_code, 404)
        self.assertEqual(self.client.post("/api/stop/missing1").status_code, 404)
        self.assertEqual(self.client.post("/api/resume/missing1").status_code, 404)
        self.assertEqual(self.client.post("/api/remove/missing1").status_code, 404)

        self.insert("finished1")
        vdl.db_update_download("finished1", status="finished")
        self.assertEqual(self.client.post("/api/pause/finished1").status_code, 409)
        self.assertEqual(self.client.post("/api/unpause/finished1").status_code, 409)
        self.assertEqual(self.client.post("/api/resume/finished1").status_code, 409)

        self.insert("active01")
        vdl.db_update_download("active01", status="downloading")
        self.assertEqual(self.client.post("/api/remove/active01").status_code, 409)

    def test_pause_unpause_and_stop_apply_only_to_active_workers(self):
        self.insert("pause001")
        vdl.db_update_download("pause001", status="downloading")
        self.assertEqual(self.client.post("/api/pause/pause001").status_code, 200)
        progress = threading.Thread(
            target=vdl.progress_hook,
            args=({
                "status": "downloading",
                "downloaded_bytes": 5,
                "total_bytes": 10,
                "info_dict": {},
            }, "pause001"),
        )
        progress.start()
        deadline = time.monotonic() + 1
        while time.monotonic() < deadline:
            row = vdl.db_list_downloads()[0]
            if row["status"] == "paused":
                break
            time.sleep(0.01)
        self.assertEqual(row["status"], "paused")

        self.assertEqual(self.client.post("/api/unpause/pause001").status_code, 200)
        progress.join(1)
        self.assertFalse(progress.is_alive())
        self.assertEqual(
            vdl.db_list_downloads()[0]["status"],
            "downloading",
        )

        self.assertEqual(self.client.post("/api/stop/pause001").status_code, 200)
        with self.assertRaises(vdl.DownloadCancelled):
            vdl.progress_hook({"status": "downloading"}, "pause001")

        self.insert("terminal1")
        vdl.db_update_download("terminal1", status="cancelled")
        response = self.client.post("/api/stop/terminal1")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["status"], "cancelled")

    def test_simultaneous_resume_requests_start_exactly_one_worker(self):
        download_id = self.insert("race0001")
        vdl.db_update_download(download_id, status="cancelled")
        request_barrier = threading.Barrier(2)
        clients = [self.authenticated_client(), self.authenticated_client()]
        real_thread = threading.Thread
        starts = []

        class RecordingWorker:
            def __init__(self, target=None, args=(), **_kwargs):
                self.target = target
                self.args = args
                self.daemon = False

            def start(self):
                starts.append(self.args)

        responses = []

        def resume(index):
            # Concurrent clients contend at the production route boundary;
            # reads inside its serialization lock must remain serializable.
            request_barrier.wait(timeout=2)
            responses.append(clients[index].post(f"/api/resume/{download_id}").status_code)

        with (
            mock.patch.object(vdl.threading, "Thread", RecordingWorker),
        ):
            requests = [real_thread(target=resume, args=(index,)) for index in range(2)]
            for request_thread in requests:
                request_thread.start()
            for request_thread in requests:
                request_thread.join(3)

        self.assertFalse(any(request_thread.is_alive() for request_thread in requests))
        self.assertEqual(sorted(responses), [200, 409])
        self.assertEqual(starts, [("https://fixture.invalid/video", download_id)])

    def test_resume_remove_race_has_one_consistent_winner(self):
        download_id = self.insert("remove-race")
        vdl.db_update_download(download_id, status="cancelled")
        request_barrier = threading.Barrier(2)
        clients = {name: self.authenticated_client() for name in ("resume", "remove")}
        real_thread = threading.Thread
        starts = []

        class RecordingWorker:
            def __init__(self, target=None, args=(), **_kwargs):
                self.args = args
                self.daemon = False

            def start(self):
                starts.append(self.args)

        responses = {}

        def post(name, path):
            # Race admission before either request records ownership of the attempt.
            request_barrier.wait(timeout=2)
            responses[name] = clients[name].post(path).status_code

        with (
            mock.patch.object(vdl.threading, "Thread", RecordingWorker),
        ):
            requests = [
                real_thread(
                    target=post,
                    args=("resume", f"/api/resume/{download_id}"),
                ),
                real_thread(
                    target=post,
                    args=("remove", f"/api/remove/{download_id}"),
                ),
            ]
            for request_thread in requests:
                request_thread.start()
            for request_thread in requests:
                request_thread.join(3)

        self.assertFalse(any(request_thread.is_alive() for request_thread in requests))
        self.assertIn(
            responses,
            [
                {"resume": 200, "remove": 409},
                {"resume": 404, "remove": 200},
                {"resume": 409, "remove": 200},
            ],
        )
        if responses["resume"] == 200:
            self.assertEqual(vdl.db_get_download(download_id)["status"], "starting")
            self.assertEqual(len(starts), 1)
        else:
            self.assertIsNone(vdl.db_get_download(download_id))
            self.assertEqual(starts, [])

    def test_init_db_recovers_all_abandoned_active_states(self):
        for index, status in enumerate(("starting", "downloading", "paused")):
            download_id = f"crash{index}"
            self.insert(download_id)
            vdl.db_update_download(download_id, status=status)
        vdl.init_db()
        for index in range(3):
            row = vdl.db_get_download(f"crash{index}")
            self.assertEqual((row["status"], row["progress"]), ("interrupted", "Interrupted"))

    def test_worker_slot_is_released_after_success_error_and_cancel(self):
        for outcome in ("success", "error", "cancel"):
            with self.subTest(outcome=outcome):
                FakeYoutubeDL.reset()
                download_id = self.insert(f"slot-{outcome}")
                FakeYoutubeDL.fail_downloads = outcome == "error"
                if outcome == "cancel":
                    vdl.request_cancel(download_id)
                with (
                    mock.patch.object(vdl.yt_dlp, "YoutubeDL", FakeYoutubeDL),
                    mock.patch.object(vdl, "ffprobe_resolution", return_value="360p"),
                ):
                    vdl.background_download("https://fixture.invalid/video", download_id)
                self.assertEqual(vdl._active_worker_count, 0)
                self.assertEqual(vdl._worker_queue, [])


if __name__ == "__main__":
    unittest.main()
