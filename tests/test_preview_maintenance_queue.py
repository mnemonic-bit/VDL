"""Browser-demand scheduling and preview delivery with a fake clock."""
import os
import sqlite3
import threading
import unittest
from unittest import mock

from tests import test_asset_queue as support


class PreviewMaintenanceQueueTests(unittest.TestCase):
    setUp = support.AssetQueueTests.setUp
    db = support.AssetQueueTests.db
    generate = support.AssetQueueTests.generate
    add = support.AssetQueueTests.add
    rows = support.AssetQueueTests.rows
    drain = support.AssetQueueTests.drain

    def path(self, entry, kind, *, version=6):
        suffix = '.thumbnail' if kind == 'thumbnail' else f'.preview-v{version}.mp4'
        return os.path.join(os.path.dirname(entry['filename']), entry['id'] + suffix)

    def make_queue(self, generate=None, versions=None):
        versions = versions or {'thumbnail': 2, 'montage': 6}
        queue = support.AssetQueueTests.make_queue(self, generate, versions)
        queue.asset_path = lambda entry, kind: self.path(entry, kind, version=versions[kind])
        return queue

    def legacy(self, name='legacy', *, known=True):
        entry = self.add(name, register=False)
        path = self.path(entry, 'montage').replace('preview-v6', 'preview-v5')
        with open(path, 'wb') as output:
            output.write(b'legacy montage')
        with open(self.path(entry, 'thumbnail'), 'wb') as output:
            output.write(b'thumbnail')
        if known:
            with self.db() as conn:
                conn.execute('INSERT INTO generated_assets(download_id,kind,version,source,state) VALUES (?,?,?,?,?)',
                             (name, 'montage', 5, self.queue._identity(entry['filename']), 'ready'))
        self.queue.register(entry)
        return entry, path

    def outcome_events(self, queue=None):
        return (queue or self.queue).system_logs()['items']

    def download_state(self, entry):
        with self.db() as conn:
            return tuple(conn.execute('SELECT preview_state,preview_version FROM downloads WHERE id=?',
                                      (entry['id'],)).fetchone())

    def watch_preview_publication(self, entry):
        published = threading.Event()

        def notify(ids):
            if entry['id'] in ids and self.download_state(entry)[0] == 'ready':
                published.set()

        self.queue.notify = notify
        return published

    def test_preview_worker_retries_unexpected_resolution_failure(self):
        entry = self.add('queued', register=False)
        self.assertEqual(self.queue.request_preview(entry), 'queued')
        resolve = self.queue._resolve
        fault = threading.Event()
        published = self.watch_preview_publication(entry)

        def fail_once(download_id):
            if threading.current_thread() is self.queue._thread and not fault.is_set():
                fault.set()
                raise RuntimeError('Test preview resolution failure')
            return resolve(download_id)

        with (mock.patch.object(self.queue, '_resolve', side_effect=fail_once),
              self.assertLogs('asset_generation', 'ERROR') as logs):
            preview = self.queue.start()
            try:
                self.assertTrue(fault.wait(2))
                self.assertTrue(published.wait(3), 'Accepted preview did not publish after resolution failed')
                self.assertTrue(preview.is_alive())
                self.assertTrue(self.queue._thumbnail_thread.is_alive())
                self.assertEqual(self.queue.maintenance_status(), {'waiting': 0, 'generating': 0})
                self.assertEqual(self.generated.count(('queued.mp4', 'montage')), 1)
            finally:
                self.queue.stop()
        self.assertIn('Test preview resolution failure', logs.output[0])

    def test_preview_worker_recovers_unexpected_publication_failure(self):
        entry = self.add('claimed', register=False)
        self.assertEqual(self.queue.request_preview(entry), 'queued')
        sync_directory = self.queue._sync_directory
        fault = threading.Event()
        published = self.watch_preview_publication(entry)

        def fail_once(path):
            if path == self.path(entry, 'montage') and not fault.is_set():
                fault.set()
                raise RuntimeError('Test preview publication failure')
            return sync_directory(path)

        with (mock.patch.object(self.queue, '_sync_directory', side_effect=fail_once),
              self.assertLogs('asset_generation', 'ERROR') as logs):
            self.queue.start()
            try:
                self.assertTrue(fault.wait(2))
                self.assertTrue(published.wait(3), 'Claimed preview did not recover its publication')
                self.assertEqual(self.queue.maintenance_status(), {'waiting': 0, 'generating': 0})
                self.assertEqual(self.generated.count(('claimed.mp4', 'montage')), 1)
                self.assertEqual([event['event_type'] for event in self.outcome_events()], ['preview_published'])
            finally:
                self.queue.stop()
        self.assertIn('Test preview publication failure', logs.output[0])

    def test_preview_worker_restarts_without_replacing_live_thumbnail_worker(self):
        entry = self.add('queued', register=False)
        self.assertEqual(self.queue.request_preview(entry), 'queued')
        resolve = self.queue._resolve
        published = self.watch_preview_publication(entry)

        def fail_preview(download_id):
            if threading.current_thread() is self.queue._thread:
                raise RuntimeError('Test persistent preview failure')
            return resolve(download_id)

        with (mock.patch.object(self.queue, '_resolve', side_effect=fail_preview),
              self.assertLogs('asset_generation', 'ERROR') as logs):
            original = self.queue.start()
            original.join(5)
        self.assertFalse(original.is_alive())
        self.assertEqual(len(logs.records), self.queue.MAX_PREVIEW_WORKER_FAILURES)
        self.assertIn('Preview processing stopped', logs.output[-1])
        self.assertFalse(self.queue.preview_worker_running())
        thumbnail = self.queue._thumbnail_thread
        self.assertTrue(thumbnail.is_alive())
        self.assertEqual(self.queue.maintenance_status(), {'waiting': 1, 'generating': 0})

        replacement = self.queue.start()
        self.assertIsNot(replacement, original)
        self.assertIs(self.queue._thumbnail_thread, thumbnail)
        self.assertTrue(published.wait(3))
        self.assertTrue(self.queue.preview_worker_running())
        self.assertEqual(self.queue.maintenance_status(), {'waiting': 0, 'generating': 0})

    def test_cached_thumbnails_queue_missing_before_stale_and_keep_fifo(self):
        stale, stale_path = self.legacy('stale')
        first = self.add('first', register=False)
        second = self.add('second', register=False)
        current, _ = self.legacy('current')
        with open(self.path(current, 'montage'), 'wb') as output:
            output.write(b'current preview')
        with self.db() as conn:
            conn.execute(
                "INSERT INTO generated_assets(download_id,kind,version,source,state) "
                "VALUES (?,'montage',6,?,'ready')",
                (current['id'], self.queue._identity(current['filename'])),
            )

        self.assertEqual(self.queue.delivery(stale)['path'], stale_path)
        for entry in (stale, first, second, first):
            self.assertEqual(self.queue.request_preview(entry), 'queued')
        self.assertEqual(self.queue.request_preview(current), 'ready')
        self.assertEqual(self.download_state(current), ('ready', 6))
        self.assertEqual(self.download_state(stale), ('queued', 5))
        self.assertEqual(self.download_state(first), ('queued', None))
        self.assertEqual(self.queue.maintenance_status()['waiting'], 3)
        self.assertEqual(self.drain(), 3)
        self.assertEqual(self.generated, [('first.mp4', 'montage'), ('second.mp4', 'montage'),
                                          ('stale.mp4', 'montage')])
        self.assertEqual(self.queue.maintenance_status()['waiting'], 0)
        self.assertEqual([event['event_type'] for event in self.outcome_events()],
                         ['preview_published'] * 3)

    def test_latest_direct_requests_run_first_after_active_encode(self):
        active, first, promoted = [self.add(name, register=False)
                                   for name in ('active', 'first', 'promoted')]
        entered, release = threading.Event(), threading.Event()

        def blocked(kind, source, target):
            if source == active['filename']:
                entered.set()
                if not release.wait(3):
                    raise RuntimeError('Test did not release the active encode')
            return self.generate(kind, source, target)

        statuses = []
        self.queue.notify_maintenance = lambda: statuses.append(self.queue.maintenance_status())
        self.queue.generate = blocked
        self.queue.request_preview(active, direct=True)
        thread = threading.Thread(target=self.queue.step)
        thread.start()
        try:
            self.assertTrue(entered.wait(2))
            self.assertIn({'waiting': 0, 'generating': 1}, statuses)
            self.queue.request_preview(first)
            self.queue.request_preview(promoted)
            self.queue.request_preview(promoted, direct=True)
            self.queue.request_preview(first, direct=True)
            self.queue.request_preview(promoted, direct=True)
            status = self.queue.maintenance_status()
            self.assertEqual((status['waiting'], status['generating']), (2, 1))
            self.assertFalse(self.queue.step())
            self.assertEqual(self.outcome_events(), [])
        finally:
            release.set()
            thread.join(3)
        self.assertFalse(thread.is_alive())
        self.drain()
        self.assertFalse(self.queue.step())
        self.assertEqual(self.generated, [('active.mp4', 'montage'), ('promoted.mp4', 'montage'),
                                          ('first.mp4', 'montage')])
        self.assertEqual([event['event_type'] for event in self.outcome_events()],
                         ['preview_published'] * 3)
        self.assertEqual(self.queue.maintenance_status()['waiting'], 0)

    def test_hover_requests_replacement_and_keeps_active_old_reader_pinned(self):
        entry, path = self.legacy()
        old = self.queue.delivery(entry, lease=True)
        self.queue.request_preview(entry, direct=True)
        self.assertTrue(self.queue.step())
        self.assertNotEqual(self.queue.delivery(entry)['identity'], old['identity'])
        self.assertEqual(self.queue.delivery(entry, old['identity'], lease=True)['path'], path)
        self.now += 119
        self.queue.maintenance.cleanup()
        self.assertTrue(os.path.exists(path))
        self.now += 2
        self.queue.maintenance.cleanup()
        self.assertFalse(os.path.exists(path))
        self.assertFalse(self.queue.delivery(entry, old['identity'])['available'])

    def test_pending_recipe_upgrade_serves_old_reader_during_encode_and_restart_cleanup(self):
        entry, path = self.legacy()
        old = self.queue.delivery(entry, lease=True)
        entered, release = threading.Event(), threading.Event()

        def blocked(kind, source, target):
            entered.set()
            if not release.wait(3):
                return False
            return self.generate(kind, source, target)

        self.queue.generate = blocked
        self.queue.request_preview(entry, direct=True)
        thread = threading.Thread(target=self.queue.step)
        thread.start()
        try:
            self.assertTrue(entered.wait(2))
            self.assertEqual(self.queue.delivery(entry)['identity'], old['identity'])
            self.assertEqual(self.queue.delivery(entry, old['identity'], lease=True)['path'], path)
            self.assertTrue(os.path.isfile(path))
        finally:
            release.set()
            thread.join(3)
        self.assertFalse(thread.is_alive())
        self.assertTrue(self.queue.delivery(entry)['current'])
        self.assertTrue(os.path.exists(path))

        # Restart after publication must resume retirement, not encode again.
        replacement = self.make_queue()
        replacement._recover()
        self.assertTrue(replacement.delivery(entry, old['identity'])['available'])
        self.now += 121
        replacement.maintenance.cleanup()
        self.assertFalse(os.path.exists(path))
        self.assertTrue(replacement.delivery(entry)['current'])
        self.assertFalse(replacement.step())
        self.assertEqual(len(self.generated), 1)

    def test_missing_provenance_never_adopts_an_old_named_file(self):
        entry, path = self.legacy(known=False)
        self.assertFalse(self.queue.delivery(entry)['available'])
        self.assertEqual(self.queue.maintenance_status()['waiting'], 0)
        self.assertFalse(self.queue.step())
        self.assertTrue(os.path.exists(path), 'Unverified ownership is retained, not guessed')

    def test_failed_upgrade_keeps_fallback_and_hover_does_not_reset_backoff(self):
        entry, path = self.legacy()
        self.queue.log_level = lambda _conn: 'debug'
        self.queue.generate = lambda *_args: False
        self.queue.request_preview(entry, direct=True)
        for advance in (30, 300, 10000):
            self.assertTrue(self.queue.step())
            self.assertTrue(self.queue.delivery(entry)['available'])
            self.queue.register(entry)
            self.queue.request_preview(entry, direct=True)
            self.assertFalse(self.queue.step())
            self.now += advance
        self.assertEqual(self.queue.readiness(entry)['montage'], 'failed')
        self.assertEqual(self.queue.maintenance_status()['waiting'], 0)
        self.assertTrue(os.path.exists(path))
        self.assertEqual([event['event_type'] for event in self.outcome_events()], ['preview_failed'])
        replacement = self.make_queue(versions={'thumbnail': 2, 'montage': 7})
        replacement._recover()
        self.assertFalse(replacement.step())
        self.assertEqual(replacement.request_preview(entry), 'queued')
        self.assertTrue(replacement.step())
        self.assertEqual(self.download_state(entry), ('ready', 7))

    def test_retry_backoff_yields_to_other_jobs_and_survives_restart(self):
        first = self.add('first', register=False)
        second = self.add('second', register=False)

        def generate(kind, source, target):
            if source == first['filename'] and self.now == 1000:
                return False
            return self.generate(kind, source, target)

        self.queue.generate = generate
        self.queue.request_preview(first, direct=True)
        self.queue.request_preview(second)
        self.assertTrue(self.queue.step())
        self.assertTrue(self.queue.step())
        self.assertEqual(self.generated, [('second.mp4', 'montage')])
        replacement = self.make_queue(generate)
        replacement._recover()
        self.assertEqual(replacement.maintenance_status()['waiting'], 1)
        replacement.request_preview(first, direct=True)
        self.now += 29
        self.assertFalse(replacement.step())
        self.now += 1
        self.assertTrue(replacement.step())
        self.assertEqual(self.generated[-1], ('first.mp4', 'montage'))

    def test_preview_generation_timing_preserves_original_queue_wait_after_promotion(self):
        entry = self.add('timed', register=False)
        self.queue.log_level = lambda _conn: 'debug'
        computation_clock = [0.0]
        self.queue.monotonic = lambda: computation_clock[0]
        original_validate = self.queue.validate

        def validate(*args):
            self.now += 3
            computation_clock[0] += 3
            return original_validate(*args)

        def fail(*_args):
            self.now += 10
            computation_clock[0] += 10
            return False

        def succeed(*args):
            computation_clock[0] += 0.250
            return self.generate(*args)

        self.queue.validate = validate
        self.queue.generate = fail
        self.queue.request_preview(entry)
        self.now += 2
        self.queue.request_preview(entry, direct=True)
        self.now += 5
        self.assertTrue(self.queue.step())
        self.assertEqual(self.queue.system_logs(severity='debug')['items'], [])
        self.now += 33
        replacement = self.make_queue(succeed)
        replacement.log_level = self.queue.log_level
        replacement.monotonic = self.queue.monotonic
        replacement.validate = validate
        replacement._recover()
        self.assertTrue(replacement.step())
        self.assertTrue(replacement.delivery(entry)['available'])
        self.assertEqual(replacement.request_preview(entry, direct=True), 'ready')
        while replacement.step():
            pass
        events = replacement.system_logs(severity='debug')['items']
        self.assertEqual([event['event_type'] for event in events], ['preview_generated'])
        self.assertEqual(events[0]['data'], {
            'download_id': 'timed', 'queue_wait_ms': 40000, 'computation_ms': 250,
        })

    def test_publication_commit_failure_recovers_without_second_encode(self):
        entry, path = self.legacy()
        self.queue.request_preview(entry, direct=True)
        with mock.patch.object(self.queue, '_commit_publication', side_effect=sqlite3.OperationalError('full')):
            self.assertTrue(self.queue.step())
        self.assertTrue(os.path.exists(path))
        replacement = self.make_queue()
        replacement._recover()
        self.assertEqual(len(self.generated), 1)
        self.assertEqual([event['event_type'] for event in self.outcome_events(replacement)], ['preview_published'])
        self.assertTrue(replacement.delivery(entry)['current'])
        replacement._recover()
        self.assertEqual([event['event_type'] for event in self.outcome_events(replacement)], ['preview_published'])

    def test_publication_recovery_records_generation_timing_once(self):
        entry, _ = self.legacy()
        self.queue.monotonic = mock.Mock(side_effect=[0, 0.125])
        self.queue.request_preview(entry, direct=True)
        self.now += 2
        with mock.patch.object(self.queue, '_commit_publication', side_effect=sqlite3.OperationalError('full')):
            self.assertTrue(self.queue.step())
        replacement = self.make_queue()
        replacement.log_level = lambda _conn: 'debug'
        replacement._recover()
        replacement._recover()
        self.assertEqual(len(self.generated), 1)
        events = replacement.system_logs(severity='debug')['items']
        self.assertEqual([event['event_type'] for event in events], ['preview_generated'])
        self.assertEqual(events[0]['data'], {
            'download_id': entry['id'], 'queue_wait_ms': 2000, 'computation_ms': 125,
        })

    def test_publication_replace_failure_preserves_old_sequence(self):
        entry, path = self.legacy()
        self.queue.request_preview(entry)
        with mock.patch('asset_generation.os.replace', side_effect=OSError('no space')):
            self.queue.step()
        self.assertEqual(self.queue.delivery(entry)['path'], path)
        self.assertFalse(any(event['event_type'] == 'preview_published' for event in self.outcome_events()))
        self.assertEqual(self.queue.maintenance_status()['waiting'], 1)

    def test_validation_failure_never_retires_old_sequence(self):
        entry, path = self.legacy()
        self.queue.validate = lambda *_args: False
        self.queue.request_preview(entry)
        self.queue.step()
        self.assertEqual(self.queue.delivery(entry)['path'], path)
        self.assertFalse(any(event['event_type'] == 'preview_published' for event in self.outcome_events()))

    def test_cleanup_failure_is_separate_and_retried_without_generation(self):
        entry, path = self.legacy()
        self.queue.request_preview(entry)
        original_remove = os.remove
        def deny_old(candidate):
            if candidate == path:
                raise PermissionError('denied')
            return original_remove(candidate)
        with mock.patch('preview_maintenance.os.remove', side_effect=deny_old):
            self.queue.step()
        self.assertTrue(self.queue.delivery(entry)['current'])
        self.assertEqual([event['event_type'] for event in self.outcome_events()], ['preview_published'])
        self.assertTrue(os.path.exists(path))
        self.now += 121
        with mock.patch('preview_maintenance.os.remove', side_effect=deny_old):
            self.queue.maintenance.cleanup()
        self.now += 30
        self.assertFalse(self.queue.step())
        self.assertFalse(os.path.exists(path))
        self.assertEqual(len(self.generated), 1)
        self.assertEqual([event['event_type'] for event in self.outcome_events()], ['preview_published'])

    def test_change_source_revokes_old_identity_until_new_demand(self):
        entry, path = self.legacy()
        old = self.queue.delivery(entry, lease=True)
        with open(entry['filename'], 'ab') as output:
            output.write(b'changed source')
        self.assertFalse(self.queue.delivery(entry, old['identity'])['available'])
        self.queue.register(entry)
        self.assertEqual(self.queue.maintenance_status()['waiting'], 0)
        self.assertFalse(self.queue.delivery(entry)['available'])
        self.assertEqual(self.queue.request_preview(entry), 'queued')

    def test_invalidation_revokes_lease_without_erasing_log_history(self):
        entry, path = self.legacy()
        old = self.queue.delivery(entry, lease=True)
        before = self.queue.system_logs()['total']
        self.queue.invalidate(['legacy'])
        self.assertFalse(self.queue.delivery(entry, old['identity'])['available'])
        self.assertGreaterEqual(self.queue.system_logs()['total'], before)
        self.assertEqual(self.queue.maintenance_status()['waiting'], 0)

    def test_restart_at_new_recipe_preserves_accepted_order_without_backfill(self):
        stale, _ = self.legacy('stale')
        first, second, untouched = [self.add(name, register=False)
                                   for name in ('first', 'second', 'untouched')]
        self.queue.request_preview(stale)
        self.queue.request_preview(first)
        self.queue.request_preview(second)
        self.queue.request_preview(second, direct=True)
        task, worked, _ = self.queue.previews.next()
        self.assertTrue(worked)
        self.assertEqual(task['download_id'], second['id'])
        self.queue.stop()

        self.queue = self.make_queue(versions={'thumbnail': 2, 'montage': 7})
        self.queue._recover()
        self.assertEqual(self.queue.maintenance_status()['waiting'], 3)
        self.assertTrue(self.queue.delivery(stale)['available'])
        self.assertFalse(self.queue.delivery(stale)['current'])
        self.drain()
        self.assertFalse(self.queue.step())
        self.assertEqual(self.generated, [('second.mp4', 'montage'), ('first.mp4', 'montage'),
                                          ('stale.mp4', 'montage')])
        self.assertTrue(all(self.queue.delivery(entry)['current'] for entry in (stale, first, second)))
        self.assertFalse(self.queue.delivery(untouched)['available'])
        self.assertEqual(self.queue.readiness(untouched)['montage'], 'pending')

    def test_migration_carries_forward_intentional_hover_without_backfill(self):
        demanded = self.add('demanded', register=False)
        automatic = self.add('automatic', register=False)
        with self.db() as conn:
            for entry in (demanded, automatic):
                conn.execute(
                    "INSERT INTO generated_assets(download_id,kind,version,source,state) "
                    "VALUES (?,'montage',5,?,'queued')",
                    (entry['id'], self.queue._identity(entry['filename'])),
                )
            conn.execute("INSERT INTO asset_demand_tabs VALUES ('owner','tab',1,'hover',1,1000)")
            conn.execute("INSERT INTO asset_demands VALUES ('owner','tab','demanded','montage',2,0)")
            conn.execute("INSERT INTO asset_demands VALUES ('owner','tab','automatic','montage',3,1)")
        self.queue._recover()
        self.assertEqual(self.queue.maintenance_status(), {'waiting': 1, 'generating': 0})
        self.assertTrue(self.queue.step())
        self.assertFalse(self.queue.step())
        self.assertEqual(self.generated, [('demanded.mp4', 'montage')])
        self.assertTrue(self.queue.delivery(demanded)['current'])
        self.assertEqual(self.queue.readiness(automatic)['montage'], 'pending')

    def test_shutdown_during_encode_recovers_accepted_work_without_publication(self):
        entry, path = self.legacy()
        entered, release = threading.Event(), threading.Event()
        def blocked(kind, source, target):
            entered.set()
            release.wait(3)
            return self.generate(kind, source, target)
        self.queue.generate = blocked
        self.queue.request_preview(entry)
        thread = threading.Thread(target=self.queue.step)
        thread.start()
        self.assertTrue(entered.wait(2))
        self.queue.stop()
        release.set()
        thread.join(3)
        self.assertFalse(any(event['event_type'] == 'preview_published' for event in self.outcome_events()))
        self.assertEqual(self.queue.delivery(entry)['path'], path)
        self.assertFalse(self.queue.step())
        replacement = self.make_queue()
        replacement._recover()
        self.assertEqual(replacement.maintenance_status()['waiting'], 1)
        self.assertTrue(replacement.step())
        self.assertTrue(replacement.delivery(entry)['current'])
        self.assertEqual([event['event_type'] for event in self.outcome_events(replacement)], ['preview_published'])

    def test_publications_and_terminal_outcomes_replace_pass_reports(self):
        first = self.add('first', register=False)
        missing = self.add('missing', register=False)
        with self.db() as conn:
            conn.execute(
                "INSERT INTO system_logs(timestamp,severity,event_type,component,lifecycle_state,"
                "message,data,counters) VALUES ('2026-01-01T00:00:00Z','info','finished',"
                "'Preview cache','completed','Historical pass recorded.','{}','{}')"
            )
        for entry in (first, missing):
            self.queue.request_preview(entry)
        os.remove(missing['filename'])
        self.assertTrue(self.queue.step())
        self.assertEqual(self.queue.maintenance_status()['waiting'], 1)
        self.queue.step()
        self.assertEqual(self.queue.maintenance_status()['waiting'], 0)
        replacement = self.make_queue()
        replacement._recover()
        self.assertFalse(replacement.step())
        logs = replacement.system_logs(page_size=1)
        self.assertEqual(logs['total'], 3)
        second = replacement.system_logs(page=2, page_size=1, snapshot_id=logs['snapshot_id'])
        self.assertNotEqual(logs['items'][0]['id'], second['items'][0]['id'])
        self.assertEqual(replacement.system_logs(text='Historical pass recorded')['total'], 1)
        self.assertCountEqual([event['event_type'] for event in self.outcome_events(replacement)],
                              ['preview_published', 'preview_unavailable', 'finished'])

    def test_changed_source_during_encode_requires_new_demand(self):
        entry = self.add('changed', register=False)

        def replace(kind, source, target):
            result = self.generate(kind, source, target)
            with open(source, 'ab') as output:
                output.write(b'replaced source')
            return result

        self.queue.generate = replace
        self.queue.request_preview(entry)
        self.assertTrue(self.queue.step())
        self.assertFalse(os.path.exists(self.path(entry, 'montage')))
        self.assertFalse(self.queue.delivery(entry)['available'])
        self.assertFalse(self.queue.step())
        self.assertFalse(any(event['event_type'] == 'preview_published' for event in self.outcome_events()))
        self.queue.generate = self.generate
        self.queue.request_preview(entry, direct=True)
        self.assertTrue(self.queue.step())
        self.assertTrue(self.queue.delivery(entry)['current'])

    def test_source_replaced_after_sync_does_not_publish_encoded_bytes(self):
        entry = self.add('replaced', register=False)
        sync_file = self.queue._sync_file

        def sync_then_replace(path):
            sync_file(path)
            replacement = entry['filename'] + '.replacement'
            with open(replacement, 'wb') as output:
                output.write(b'replacement source')
            os.replace(replacement, entry['filename'])

        self.queue.request_preview(entry)
        with mock.patch.object(self.queue, '_sync_file', side_effect=sync_then_replace):
            self.assertTrue(self.queue.step())
        self.assertFalse(os.path.exists(self.path(entry, 'montage')))
        self.assertFalse(self.queue.delivery(entry)['available'])
        self.assertEqual(self.download_state(entry), ('pending', None))
        self.assertFalse(self.queue.step())
        events = self.outcome_events()
        self.assertEqual([event['event_type'] for event in events], ['preview_unavailable'])
        self.assertEqual(events[0]['data']['reason'], 'source_replaced')

    def test_lost_current_cache_repairs_on_demand(self):
        entry = self.add('lost', register=False)
        self.queue.request_preview(entry)
        self.assertTrue(self.queue.step())
        os.remove(self.path(entry, 'montage'))
        self.assertFalse(self.queue.delivery(entry)['available'])
        self.assertFalse(self.queue.step())
        self.assertEqual(self.queue.request_preview(entry), 'queued')
        self.assertEqual(self.download_state(entry), ('queued', None))
        self.assertTrue(self.queue.step())
        self.assertTrue(self.queue.delivery(entry)['current'])
        self.assertEqual(self.download_state(entry), ('ready', 6))
        self.assertEqual([event['event_type'] for event in self.outcome_events()],
                         ['preview_published'] * 2)

    def test_restored_queued_source_can_be_requested_again(self):
        entry = self.add('missing', register=False)
        self.queue.request_preview(entry)
        moved = entry['filename'] + '.moved'
        os.rename(entry['filename'], moved)
        self.queue.step()
        self.assertEqual(self.queue.maintenance_status()['waiting'], 0)
        self.assertEqual([event['event_type'] for event in self.outcome_events()],
                         ['preview_unavailable'])
        self.assertEqual(self.generated, [])
        os.rename(moved, entry['filename'])
        self.assertEqual(self.queue.request_preview(entry), 'queued')
        self.assertTrue(self.queue.step())
        self.assertTrue(self.queue.delivery(entry)['current'])

    def test_zero_excerpts_is_terminal_until_recipe_changes(self):
        from asset_generation import PreviewUnavailable

        entry = self.add('short', register=False)
        generate = mock.Mock(side_effect=PreviewUnavailable('Zero usable excerpts'))
        self.queue.generate = generate
        self.queue.request_preview(entry, direct=True)
        self.assertTrue(self.queue.step())
        self.assertEqual(self.queue.readiness_many([entry])[entry['id']]['montage'], 'unavailable')
        for _ in range(3):
            self.assertEqual(self.queue.request_preview(entry, direct=True), 'unavailable')
            self.assertFalse(self.queue.step())
        generate.assert_called_once()
        self.assertEqual([event['event_type'] for event in self.outcome_events()],
                         ['preview_unavailable'])
        replacement = self.make_queue(versions={'thumbnail': 2, 'montage': 7})
        replacement._recover()
        self.assertFalse(replacement.step())
        self.assertEqual(replacement.request_preview(entry, direct=True), 'queued')
        self.assertTrue(replacement.step())
        self.assertTrue(replacement.delivery(entry)['current'])

    def test_lost_replacement_reactivates_valid_legacy_even_after_retirement_grace(self):
        entry, path = self.legacy()
        old = self.queue.delivery(entry, lease=True)
        self.queue.request_preview(entry)
        self.queue.step()
        os.remove(self.path(entry, 'montage'))
        self.now += 121
        self.queue.maintenance.cleanup()
        self.assertTrue(os.path.exists(path))
        self.assertEqual(self.queue.delivery(entry)['identity'], old['identity'])
        self.assertTrue(self.queue.delivery(entry, old['identity'], lease=True)['available'])

    def test_cleanup_failed_batch_does_not_starve_later_owned_files(self):
        entries = [self.legacy(name) for name in ('one', 'two')]
        for entry, _path in entries:
            self.queue.request_preview(entry, direct=True)
            self.queue.step()
        self.now += 121
        self.queue.BATCH_SIZE = 1
        with self.db() as conn:
            first = conn.execute('SELECT path FROM preview_deliveries WHERE selected=0 ORDER BY identity LIMIT 1').fetchone()[0]
        original_remove = os.remove
        def deny_first(path):
            if path == first:
                raise PermissionError('denied')
            return original_remove(path)
        with mock.patch('preview_maintenance.os.remove', side_effect=deny_first):
            self.queue.maintenance.cleanup()
            self.queue.maintenance.cleanup()
        self.assertTrue(os.path.exists(first))
        self.assertEqual(sum(os.path.exists(path) for entry, path in entries), 1)

    def test_bulk_read_snapshot_identity_matches_later_provenance_adoption(self):
        entry = self.add('bulk-read', register=False)
        old = self.path(entry, 'montage').replace('preview-v6', 'preview-v5')
        with open(old, 'wb') as output:
            output.write(b'old')
        with self.db() as conn:
            conn.execute('INSERT INTO generated_assets(download_id,kind,version,source,state) VALUES (?,?,?,?,?)',
                         (entry['id'], 'montage', 5, self.queue._identity(entry['filename']), 'ready'))
        with self.lock:
            metadata = self.queue.readiness_many([entry], include_delivery=True)[entry['id']]['montage_delivery']
        self.assertTrue(metadata['available'])
        self.queue.register(entry)
        self.assertEqual(self.queue.delivery(entry, metadata['identity'], lease=True)['identity'], metadata['identity'])

    def test_failed_file_sync_preserves_fallback_and_keeps_retry_waiting(self):
        entry, path = self.legacy()
        self.queue.request_preview(entry)
        with mock.patch('asset_generation.os.fsync', side_effect=OSError('disk failure')):
            self.queue.step()
        self.assertEqual(self.queue.delivery(entry)['path'], path)
        self.assertFalse(any(event['event_type'] == 'preview_published' for event in self.outcome_events()))
        self.assertEqual(self.queue.maintenance_status()['waiting'], 1)

    def test_directory_sync_failure_recovers_journal_before_logging_publication(self):
        entry, path = self.legacy()
        self.queue.request_preview(entry)
        with mock.patch.object(self.queue, '_sync_directory', side_effect=OSError('disk failure')):
            self.queue.step()
        self.assertEqual(self.queue.delivery(entry)['path'], path)
        self.assertFalse(any(event['event_type'] == 'preview_published' for event in self.outcome_events()))
        replacement = self.make_queue()
        replacement._recover()
        self.assertEqual(len(self.generated), 1)
        self.assertEqual([event['event_type'] for event in self.outcome_events(replacement)], ['preview_published'])

    def test_legacy_lazy_adoption_without_startup_discovery(self):
        entry = self.add('lazy', register=False)
        old = self.path(entry, 'montage').replace('preview-v6', 'preview-v5')
        with open(old, 'wb') as output:
            output.write(b'old')
        with self.db() as conn:
            conn.execute('INSERT INTO generated_assets(download_id,kind,version,source,state) VALUES (?,?,?,?,?)',
                         ('lazy','montage',5,self.queue._identity(entry['filename']),'ready'))
        self.assertEqual(self.queue.delivery(entry)['path'], old)
