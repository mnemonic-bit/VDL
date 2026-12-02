import json
import os
import secrets
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest import mock

import vdl
from tests.support.app_case import AppCase


class EntryRemovalTest(AppCase):
    def setUp(self):
        super().setUp()
        self.source = self.finished_file('removeproto', 'Original.mp4', b'admitted-media')

    def attempt(self, *, target='removeproto', scope='entry-and-files', created=None, revision=None):
        state = self.client.get('/api/downloads/' + target + '/editable-state').json
        return {'scope': scope, 'expected_revision': revision if revision is not None else state['removal_revision'],
                'client_mutation_id': str(int((time.time() if created is None else created) * 1000)) + '-' + secrets.token_hex(16)}

    def mutate(self, payload, client=None, target='removeproto'):
        return (client or self.client).post('/api/remove/' + target, json=payload)

    def receipt(self, payload, client=None):
        return (client or self.client).get('/api/mutations/' + payload['client_mutation_id'])

    def operation(self, payload):
        with vdl.db() as conn:
            row = conn.execute('SELECT * FROM removal_operations WHERE mutation_id = ?', (payload['client_mutation_id'],)).fetchone()
        return dict(row) if row else None

    def crash(self, payload, phase):
        def checkpoint(actual, operation):
            if actual == phase:
                raise RuntimeError('injected restart')
        with mock.patch.object(vdl, '_removal_checkpoint', side_effect=checkpoint):
            with self.assertRaisesRegex(RuntimeError, 'injected restart'):
                self.mutate(payload)

    def test_current_removal_waits_for_worker_and_keeps_earlier_attempts(self):
        target = self.insert('remove-active')
        url = vdl.db_get_download(target)['url']
        vdl.db_update_download(target, status='error', progress='First attempt failed')
        vdl.db_update_download(target, status='starting', progress='0%')
        partial = Path(self.download_dir, f'fixture_{target}.mp4.part')
        worker_ready, cancelled, release = (threading.Event() for _ in range(3))

        def held_worker(_url, _target, _cookies):
            with partial.open('wb') as output:
                output.write(b'partial')
                output.flush()
                vdl.db_update_download(target, status='downloading', output_dir=self.download_dir)
                worker_ready.set()
                self.assertTrue(cancelled.wait(5))
                vdl.db_update_download(target, status='cancelled')
                self.assertTrue(release.wait(5))

        def signal_cancel(download_id):
            request_cancel(download_id)
            cancelled.set()

        request_cancel = vdl.request_cancel
        delete_client = self.authenticated_client()
        with (
            mock.patch.object(vdl, '_background_download', side_effect=held_worker),
            mock.patch.object(vdl, 'request_cancel', side_effect=signal_cancel),
            ThreadPoolExecutor(max_workers=2) as pool,
        ):
            worker = pool.submit(vdl.background_download, url, target)
            try:
                self.assertTrue(worker_ready.wait(2))
                payload = self.attempt(target=target, scope='current-download-and-files')
                removal = pool.submit(self.mutate, payload, delete_client, target)
                self.assertTrue(cancelled.wait(2), 'Remove did not request worker cancellation')
                self.assertFalse(removal.done())
                self.assertEqual(partial.read_bytes(), b'partial')
                self.assertEqual(self.receipt(payload).json['code'], 'removal_waiting_for_worker')
                self.assertEqual(self.client.post(f'/api/resume/{target}').status_code, 409)
            finally:
                cancelled.set()
                release.set()
            worker.result(timeout=3)
            result = removal.result(timeout=3)

        self.assertEqual(result.status_code, 200, result.json)
        self.assertGreater(int(result.json['removal_revision']), int(payload['expected_revision']))
        self.assertFalse(partial.exists())
        self.assertIsNone(vdl.db_get_download(target))
        attempts = [item for item in self.client.get('/api/history').json['items']
                    if item['source_reference'] == url and item['download_id'] is None]
        self.assertEqual([item['status'] for item in attempts], ['removed', 'error'])
        self.assertEqual(attempts[1]['error_summary'], 'First attempt failed')
        self.assertFalse(attempts[0]['can_retry'])
        self.assertFalse(attempts[0]['can_resume'])
        self.assertEqual(self.receipt(payload).json, result.json)

    def test_current_removal_takes_queued_work_out_of_admission(self):
        target = self.insert('remove-queued', 'https://queue.invalid/video')
        url = vdl.db_get_download(target)['url']
        with vdl._worker_condition:
            vdl._worker_queue.append({'id': target, 'url': url, 'host': 'queue.invalid',
                                      'cookies': None})
        payload = self.attempt(target=target, scope='current-download-and-files')
        result = self.mutate(payload, target=target)
        self.assertEqual(result.status_code, 200, result.json)
        self.assertIsNone(vdl.db_get_download(target))
        self.assertFalse(any(job['id'] == target for job in vdl._worker_queue))
        attempts = self.client.get('/api/history', query_string={'filter': 'status:removed'}).json
        self.assertEqual([item['source_reference'] for item in attempts['items']], [url])

    def test_current_removal_recovers_after_restart_before_stopping(self):
        target = self.insert('remove-paused', 'https://paused.invalid/video')
        vdl.db_update_download(target, status='paused', output_dir=self.download_dir, manual_pause=True)
        partial = Path(self.download_dir, f'fixture_{target}.mp4.part')
        partial.write_bytes(b'paused partial')
        payload = self.attempt(target=target, scope='current-download-and-files')

        def checkpoint(phase, _operation):
            if phase == 'stopping':
                raise RuntimeError('injected restart')

        with mock.patch.object(vdl, '_removal_checkpoint', side_effect=checkpoint):
            with self.assertRaisesRegex(RuntimeError, 'injected restart'):
                self.mutate(payload, target=target)
        self.assertEqual(self.operation(payload)['phase'], 'stopping')
        self.assertTrue(partial.exists())

        vdl.init_db()

        result = self.receipt(payload)
        self.assertEqual(result.status_code, 200, result.json)
        self.assertIsNone(vdl.db_get_download(target))
        self.assertFalse(partial.exists())
        attempts = self.client.get('/api/history', query_string={'filter': 'status:removed'}).json
        self.assertEqual(attempts['items'][0]['source_reference'], 'https://paused.invalid/video')

    def test_scope_only_current_removal_accepts_a_manually_paused_download(self):
        target = self.insert('remove-paused-scope')
        vdl.db_update_download(target, status='paused', output_dir=self.download_dir, manual_pause=True)
        result = self.mutate({'scope': 'current-download-and-files'}, target=target)
        self.assertEqual(result.status_code, 200, result.json)
        self.assertEqual(result.json, {'message': 'Removed', 'id': target})
        self.assertIsNone(vdl.db_get_download(target))

    def test_success_correlates_removal_preserves_history_and_all_serializers(self):
        state = self.client.get('/api/downloads/removeproto/editable-state').json
        self.assertIsInstance(state['removal_revision'], str)
        self.assertIn('entry.remove', self.client.get('/api/client-capabilities').json['actions'])
        self.assertEqual(vdl.db_list_downloads()[0]['removal_revision'], state['removal_revision'])
        self.assertEqual(vdl.db_get_download('removeproto')['removal_revision'], state['removal_revision'])
        with vdl.db() as conn:
            attempts = conn.execute('SELECT id FROM download_attempts WHERE work_id = ?', ('removeproto',)).fetchall()
        payload = self.attempt()
        result = self.mutate(payload)
        self.assertEqual(result.status_code, 200, result.json)
        self.assertTrue(result.json['removed'])
        self.assertEqual(result.json['mutation']['action'], 'entry.remove')
        self.assertEqual(result.json['removal_revision'], str(int(state['removal_revision']) + 1))
        self.assertIsNone(vdl.db_get_download('removeproto'))
        self.assertFalse(os.path.lexists(self.source))
        self.assertEqual(self.receipt(payload).json, result.json)
        self.assertEqual(self.mutate(payload).json, result.json)
        with vdl.db() as conn:
            self.assertEqual([row['id'] for row in conn.execute('SELECT id FROM download_attempts WHERE work_id = ?', ('removeproto',))], [row['id'] for row in attempts])
            self.assertTrue(all(row['download_id'] is None for row in conn.execute('SELECT download_id FROM download_attempts WHERE work_id = ?', ('removeproto',))))
        self.assertFalse(any(name.startswith('.vdl-remove-') for name in os.listdir(self.download_dir)))

    def test_unrelated_cached_thumbnail_can_be_read_while_delete_is_paused(self):
        self.finished_file('other', 'Other.mp4')
        removed_entry = vdl.db_get_download('removeproto')
        removed_thumbnail = Path(vdl._thumbnail_path(removed_entry))
        removed_montage = Path(vdl._preview_path(removed_entry))
        other_thumbnail = Path(vdl._thumbnail_path(vdl.db_get_download('other')))
        removed_thumbnail.write_bytes(b'removed-frame')
        other_thumbnail.write_bytes(b'other-frame')
        delete_client = self.authenticated_client()
        thumbnail_client = self.authenticated_client()
        payload = self.attempt()
        prepared = threading.Event()
        release_removal = threading.Event()
        encoding = threading.Event()
        release_encoding = threading.Event()
        assets = vdl._get_asset_queue()
        self.assertEqual(assets.register(removed_entry), {'thumbnail': 'ready', 'montage': 'pending'})
        self.assertEqual(self.client.get('/api/preview/removeproto').status_code, 202)

        def checkpoint(phase, _operation):
            if phase == 'prepared':
                prepared.set()
                self.assertTrue(release_removal.wait(10))

        def generate(_source, destination, **_kwargs):
            Path(destination).write_bytes(b'generated-before-removal')
            encoding.set()
            return release_encoding.wait(10)

        with mock.patch.object(vdl, '_removal_checkpoint', side_effect=checkpoint), \
                mock.patch.object(vdl, 'generate_video_preview', side_effect=generate), \
                ThreadPoolExecutor(max_workers=3) as pool:
            generation = pool.submit(assets.step)
            try:
                self.assertTrue(encoding.wait(5), 'montage generation did not start')
                removal = pool.submit(self.mutate, payload, delete_client)
                try:
                    self.assertTrue(prepared.wait(5), 'deletion did not reach prepared')
                    url = '/api/thumbnail/other'
                    with pool.submit(thumbnail_client.get, url, buffered=True).result(timeout=2) as response:
                        self.assertEqual((response.status_code, response.data), (200, b'other-frame'))
                        self.assertEqual(response.headers['Cache-Control'], 'private, no-cache')
                        etag = response.headers['ETag']
                        modified = response.headers['Last-Modified']
                    with pool.submit(thumbnail_client.get, url, headers={'If-None-Match': etag}).result(timeout=2) as response:
                        self.assertEqual(response.status_code, 304)
                    with pool.submit(thumbnail_client.get, url, headers={'Range': 'bytes=6-10'}, buffered=True).result(timeout=2) as response:
                        self.assertEqual((response.status_code, response.data), (206, b'frame'))
                        self.assertEqual(response.headers['Content-Range'], 'bytes 6-10/11')
                    release_encoding.set()
                    self.assertTrue(generation.result(timeout=3))
                    self.assertFalse(removed_montage.exists())
                    self.assertFalse(removal.done())
                finally:
                    release_removal.set()
                self.assertEqual(removal.result(timeout=5).status_code, 200)
                self.assertFalse(removed_thumbnail.exists())
            finally:
                release_encoding.set()
            self.assertTrue(generation.result(timeout=5))
        self.assertFalse(removed_montage.exists())
        self.assertFalse(list(removed_montage.parent.glob(removed_montage.name + '.*')))
        self.assertTrue(other_thumbnail.exists())
        with thumbnail_client.get(url) as response:
            self.assertEqual(response.headers['ETag'], etag)
            self.assertEqual(response.headers['Last-Modified'], modified)

    def test_restart_at_every_filesystem_and_publication_boundary(self):
        for index, phase in enumerate(('prepared', 'anchor_created', 'anchored', 'source_retired', 'retired', 'committed', 'retired_removed', 'anchor_removed', 'cleaned')):
            target = 'boundary' + str(index)
            path = self.finished_file(target, target + '.mp4', b'boundary-media')
            payload = self.attempt(target=target)
            def checkpoint(actual, operation):
                if actual == phase:
                    raise RuntimeError('injected restart')
            with mock.patch.object(vdl, '_removal_checkpoint', side_effect=checkpoint):
                with self.assertRaisesRegex(RuntimeError, 'injected restart'):
                    self.mutate(payload, target=target)
            vdl.init_db()
            result = self.receipt(payload)
            self.assertEqual(result.status_code, 200, (phase, result.json))
            self.assertIsNone(vdl.db_get_download(target))
            self.assertFalse(os.path.lexists(path))
            self.assertEqual(self.mutate(payload, target=target).json, result.json)
            vdl.init_db()
            self.assertEqual(self.receipt(payload).json, result.json)

    def test_record_only_scope_leaves_media_and_has_durable_receipt(self):
        payload = self.attempt(scope='entry')
        response = self.mutate(payload)
        self.assertEqual(response.status_code, 200, response.json)
        self.assertEqual(Path(self.source).read_bytes(), b'admitted-media')
        self.assertEqual(self.receipt(payload).json, response.json)

    def test_legacy_uses_safe_ownership_journal(self):
        response = self.client.post('/api/remove/removeproto')
        self.assertEqual(response.status_code, 200, response.json)
        self.assertEqual(response.json, {'id': 'removeproto', 'message': 'Removed'})
        self.assertFalse(os.path.exists(self.source))

    def test_simultaneous_duplicate_and_fingerprint_scope_target_binding(self):
        payload = self.attempt()
        clients = [self.authenticated_client(), self.authenticated_client()]
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda client: self.mutate(payload, client), clients))
        self.assertTrue(all(result.status_code == 200 for result in results))
        self.assertEqual(results[0].json, results[1].json)
        self.assertEqual(self.mutate(dict(payload, scope='entry')).status_code, 409)
        self.finished_file('other', 'Other.mp4')
        self.assertEqual(self.mutate(payload, target='other').status_code, 409)

    def test_all_identity_and_worker_writers_advance_revision_independent_metadata_does_not(self):
        def revision():
            return int(self.client.get('/api/downloads/removeproto/editable-state').json['removal_revision'])
        before = revision()
        vdl.db_update_download('removeproto', progress='new progress', speed=2)
        vdl.db_set_download_favorite('removeproto', True)
        vdl.db_add_download_tag('removeproto', 'Music')
        self.assertEqual(revision(), before)
        for column, value in (('display_filename', 'Display.mp4'), ('status', 'error'),
                              ('output_dir', self.temp_dir.name), ('visibility', 'private'),
                              ('source_type', 'upload'), ('owner_user_id', vdl.db_get_user_by_username('admin')['id']),
                              ('command_revision', 100)):
            with vdl._db_lock, vdl.db() as conn:
                conn.execute('UPDATE downloads SET ' + column + ' = ? WHERE id = ?', (value, 'removeproto'))
            self.assertGreater(revision(), before)
            before = revision()
        vdl.init_db()
        self.assertEqual(revision(), before)

    def test_stale_revision_rejected_without_filesystem_effects(self):
        payload = self.attempt()
        vdl.db_update_download('removeproto', display_filename='New.mp4')
        response = self.mutate(payload)
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json['mutation']['outcome'], 'conflicted')
        self.assertFalse(response.json['removed'])
        self.assertTrue(os.path.exists(self.source))
        self.assertEqual(self.receipt(payload).json, response.json)

    def test_active_and_queued_workers_cannot_be_removed(self):
        for active in ('starting', 'downloading', 'paused'):
            vdl.db_update_download('removeproto', status=active)
            self.assertEqual(self.mutate(self.attempt()).status_code, 409)
        vdl.db_update_download('removeproto', status='cancelled')
        for ownership in ('live', 'queue', 'host'):
            with vdl._worker_condition:
                if ownership == 'live':
                    vdl._live_worker_ids.add('removeproto')
                elif ownership == 'queue':
                    vdl._worker_queue.append({'id': 'removeproto'})
                else:
                    vdl._worker_hosts['removeproto'] = 'fixture.invalid'
            self.assertEqual(self.mutate(self.attempt()).status_code, 409)
            with vdl._worker_condition:
                vdl._live_worker_ids.clear()
                vdl._worker_queue.clear()
                vdl._worker_hosts.clear()
        self.assertTrue(os.path.exists(self.source))

    def test_prepared_source_replacement_is_preserved_and_playback_fenced(self):
        payload = self.attempt()
        self.crash(payload, 'prepared')
        os.unlink(self.source)
        Path(self.source).write_bytes(b'unrelated')
        for _ in range(2):
            vdl.init_db()
            response = self.receipt(payload)
            self.assertEqual(response.status_code, 503)
            self.assertNotIn(self.download_dir, str(response.json))
            self.assertEqual(Path(self.source).read_bytes(), b'unrelated')
            self.assertEqual(self.client.get('/api/file/removeproto').status_code, 404)
            self.assertIsNotNone(vdl.db_get_download('removeproto'))

    def test_source_replacement_after_retirement_is_never_deleted(self):
        payload = self.attempt()
        self.crash(payload, 'retired')
        Path(self.source).write_bytes(b'new-owner')
        vdl.init_db()
        self.assertEqual(self.receipt(payload).status_code, 200)
        self.assertEqual(Path(self.source).read_bytes(), b'new-owner')

    def test_replacement_racing_exclusive_retirement_is_restored(self):
        payload = self.attempt()
        replaced = False
        def checkpoint(phase, operation):
            nonlocal replaced
            if phase == 'before_retire' and not replaced:
                os.unlink(operation['source'])
                Path(operation['source']).write_bytes(b'racing-replacement')
                replaced = True
        with mock.patch.object(vdl, '_removal_checkpoint', side_effect=checkpoint):
            response = self.mutate(payload)
        self.assertEqual(response.status_code, 503)
        self.assertEqual(Path(self.source).read_bytes(), b'racing-replacement')
        self.assertIsNotNone(vdl.db_get_download('removeproto'))
        self.assertEqual(self.receipt(payload).status_code, 503)

    def test_ambiguous_retirement_cleanup_is_truthful_and_never_unlinks_replacement(self):
        payload = self.attempt()
        self.crash(payload, 'committed')
        item = json.loads(self.operation(payload)['artifacts'])[0]
        os.unlink(item['retired'])
        Path(item['retired']).write_bytes(b'not-owned')
        for _ in range(2):
            self.assertEqual(self.receipt(payload).status_code, 503)
            self.assertEqual(Path(item['retired']).read_bytes(), b'not-owned')
        os.unlink(item['retired'])
        self.assertEqual(self.mutate(payload).status_code, 200)

    def test_pending_removal_denies_new_cached_preview_reads_and_leases(self):
        entry = vdl.db_get_download('removeproto')
        preview = Path(vdl._preview_path(entry))
        preview.write_bytes(b'cached-preview')
        assets = vdl._get_asset_queue()
        with vdl._db_lock, vdl.db() as conn:
            identity = assets.maintenance.add_delivery(
                conn, entry, assets._identity(self.source), vdl._PREVIEW_CACHE_VERSION, str(preview))
        url = '/api/preview/removeproto'
        reader = self.authenticated_client()

        def read_range():
            return reader.get(url, query_string={'asset': identity}, headers={'Range': 'bytes=0-5'})

        def renew_lease():
            return reader.post(url + '/lease', json={'asset': identity})

        with read_range() as response:
            self.assertEqual((response.status_code, response.data), (206, b'cached'))
        self.assertEqual(renew_lease().status_code, 204)

        anchored = threading.Event()
        release_removal = threading.Event()

        def checkpoint(phase, _operation):
            if phase == 'anchor_created':
                anchored.set()
                self.assertTrue(release_removal.wait(10))

        payload = self.attempt()
        delete_client = self.authenticated_client()
        with mock.patch.object(vdl, '_removal_checkpoint', side_effect=checkpoint), \
                ThreadPoolExecutor(max_workers=2) as pool:
            removal = pool.submit(self.mutate, payload, delete_client)
            try:
                self.assertTrue(anchored.wait(5))
                with pool.submit(read_range).result(timeout=3) as response:
                    self.assertEqual(response.status_code, 404)
                self.assertEqual(pool.submit(renew_lease).result(timeout=3).status_code, 404)
                self.assertFalse(removal.done())
            finally:
                release_removal.set()
            self.assertEqual(removal.result(timeout=5).status_code, 200)
        self.assertEqual(read_range().status_code, 404)
        self.assertEqual(renew_lease().status_code, 404)
        self.assertFalse(preview.exists())

    def test_file_replaced_during_inventory_returns_a_conflict_before_admission(self):
        payload = self.attempt()
        replacement = Path(self.download_dir, 'Replacement.mp4')
        replacement.write_bytes(b'replacement-media')
        capture_identity = vdl._removal_identity

        def replace_after_capture(path):
            identity = capture_identity(path)
            if path == self.source:
                os.replace(replacement, path)
            return identity

        with mock.patch.object(vdl, '_removal_identity', side_effect=replace_after_capture):
            response = self.mutate(payload)
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json['mutation']['outcome'], 'conflicted')
        self.assertEqual(self.mutate(payload).json, response.json)
        self.assertIsNone(self.operation(payload))
        self.assertEqual(Path(self.source).read_bytes(), b'replacement-media')
        self.assertEqual(self.client.get('/api/thumbnail/removeproto').status_code, 202)

    def test_recovery_requires_the_captured_media_if_it_moved_before_anchoring(self):
        payload = self.attempt()
        self.crash(payload, 'prepared')
        moved = Path(self.download_dir, 'Moved.mp4')
        os.rename(self.source, moved)
        self.assertEqual(self.receipt(payload).status_code, 503)
        self.assertIsNotNone(vdl.db_get_download('removeproto'))
        self.assertEqual(moved.read_bytes(), b'admitted-media')

    def test_pending_removal_blocks_rename_retry_resume_and_bulk_file_cleanup(self):
        payload = self.attempt()
        self.crash(payload, 'prepared')
        self.assertEqual(self.client.post('/api/rename/removeproto', json={'filename': 'Changed'}).status_code, 503)
        self.assertEqual(self.client.post('/api/retry/removeproto').status_code, 409)
        self.assertEqual(self.client.post('/api/resume/removeproto').status_code, 409)
        self.assertEqual(self.client.post('/api/library/clear').status_code, 500)
        self.assertEqual(self.mutate(payload).status_code, 200)

    def test_missing_media_is_allowed_without_touching_unrelated_files(self):
        os.unlink(self.source)
        other = Path(self.download_dir, 'Unrelated.mp4')
        other.write_bytes(b'unrelated')
        response = self.mutate(self.attempt())
        self.assertEqual(response.status_code, 200, response.json)
        self.assertEqual(other.read_bytes(), b'unrelated')

    def test_temporary_and_sidecar_files_are_owned_by_captured_stored_directory(self):
        paths = [Path(self.source + '.part'), Path(self.source + '.ytdl'),
                 Path(self.download_dir, 'Video_removeproto.f137.mp4.part')]
        for path in paths:
            path.write_bytes(b'partial')
        response = self.mutate(self.attempt())
        self.assertEqual(response.status_code, 200, response.json)
        self.assertTrue(all(not path.exists() for path in paths))

    def test_quotas_and_age_reject_without_removal(self):
        with mock.patch.object(vdl, 'MUTATION_ACTOR_RECEIPT_LIMIT', 0):
            response = self.mutate(self.attempt())
        self.assertEqual(response.status_code, 429)
        for created in (time.time() - 24 * 3600 - 10, time.time() + 310):
            self.assertEqual(self.mutate(self.attempt(created=created)).status_code, 400)
        self.assertTrue(os.path.exists(self.source))

    def test_active_journal_reserves_shared_namespace_and_survives_other_adapter_pruning(self):
        payload = self.attempt()
        self.crash(payload, 'prepared')
        with mock.patch.object(vdl.time, 'time', return_value=time.time() + 3 * 24 * 3600):
            with vdl._db_lock, vdl.db() as conn:
                vdl._prune_mutation_receipts(conn, vdl.time.time())
            with vdl.db() as conn:
                self.assertIsNotNone(conn.execute('SELECT 1 FROM mutation_receipts WHERE mutation_id = ?', (payload['client_mutation_id'],)).fetchone())
        other = {'client_mutation_id': payload['client_mutation_id'], 'expected_revision': '0', 'favorite': True}
        self.assertEqual(self.client.post('/api/favorite/removeproto', json=other).status_code, 409)
        self.assertEqual(self.mutate(payload).status_code, 200)

    def test_expired_absence_finality_serializes_behind_admitted_filesystem_work(self):
        payload = self.attempt(created=time.time() - 24 * 3600 - 10)
        receipt = self.receipt(payload)
        self.assertEqual(receipt.status_code, 404)
        self.assertTrue(receipt.json['final'])
        self.assertEqual(self.mutate(payload).status_code, 400)

    def test_postcommit_publish_failure_does_not_change_committed_receipt(self):
        payload = self.attempt()
        with mock.patch.object(vdl.event_bus, 'publish', side_effect=RuntimeError('offline SSE')):
            result = self.mutate(payload)
        self.assertEqual(result.status_code, 200)
        self.assertEqual(self.receipt(payload).json, result.json)

    def test_database_publication_and_receipt_rollback_recover_same_journal(self):
        payload = self.attempt()
        with mock.patch.object(vdl, '_db_remove_download_from_playlists', side_effect=RuntimeError('rollback')):
            with self.assertRaisesRegex(RuntimeError, 'rollback'):
                self.mutate(payload)
        self.assertIsNotNone(vdl.db_get_download('removeproto'))
        with vdl.db() as conn:
            receipt = conn.execute('SELECT status FROM mutation_receipts WHERE mutation_id = ?', (payload['client_mutation_id'],)).fetchone()
            self.assertEqual(receipt['status'], 503)
        result = self.mutate(payload)
        self.assertEqual(result.status_code, 200, result.json)
        self.assertEqual(self.mutate(payload).json, result.json)

    def test_no_filesystem_effect_holds_database_write_lock(self):
        payload = self.attempt()
        observed = []
        def wrap(name, original):
            def check(*args, **kwargs):
                self.assertTrue(vdl._db_lock.acquire(blocking=False), name)
                vdl._db_lock.release()
                observed.append(name)
                return original(*args, **kwargs)
            return check
        with mock.patch.object(vdl, '_removal_identity', side_effect=wrap('identity', vdl._removal_identity)), mock.patch.object(vdl, '_rename_noreplace', side_effect=wrap('retire', vdl._rename_noreplace)), mock.patch.object(vdl.os, 'unlink', side_effect=wrap('unlink', vdl.os.unlink)):
            self.assertEqual(self.mutate(payload).status_code, 200)
        self.assertIn('identity', observed)
        self.assertIn('retire', observed)
        self.assertIn('unlink', observed)

    def test_symlink_artifact_removal_never_follows_external_target(self):
        external = Path(self.temp_dir.name, 'external.bin')
        external.write_bytes(b'external-private')
        link = self.source + '.part'
        os.symlink(external, link)
        self.assertEqual(self.mutate(self.attempt()).status_code, 200)
        self.assertEqual(external.read_bytes(), b'external-private')
        self.assertFalse(os.path.lexists(link))

    def test_failed_filesystem_recovery_uses_no_sensitive_exception_text(self):
        payload = self.attempt()
        with mock.patch.object(vdl, '_rename_noreplace', side_effect=PermissionError(self.download_dir + '/private detail')):
            response = self.mutate(payload)
        self.assertEqual(response.status_code, 503)
        self.assertNotIn(self.download_dir, str(response.json))
        self.assertIsNotNone(vdl.db_get_download('removeproto'))
        self.assertEqual(self.mutate(payload).status_code, 200)

    def test_unknown_fields_and_non_json_body_never_enter_legacy_removal(self):
        self.assertEqual(self.client.post('/api/remove/removeproto', json={'unexpected': True}).status_code, 400)
        self.assertEqual(self.client.post('/api/remove/removeproto', data='arbitrary', content_type='text/plain').status_code, 400)
        self.assertEqual(self.client.post('/api/remove/removeproto', data='[1]', content_type='application/json').status_code, 400)
        self.assertTrue(os.path.exists(self.source))

    def test_removed_identity_cannot_be_reused_after_receipt_and_journal_pruning(self):
        payload = self.attempt()
        self.assertEqual(self.mutate(payload).status_code, 200)
        with vdl._db_lock, vdl.db() as conn:
            vdl._prune_mutation_receipts(conn, time.time() + 3 * 24 * 3600)
            self.assertIsNone(conn.execute('SELECT 1 FROM removal_operations WHERE mutation_id = ?', (payload['client_mutation_id'],)).fetchone())
        with self.assertRaises(Exception) as error:
            self.insert('removeproto')
        self.assertIn('identities cannot be reused', str(error.exception).lower())

    def test_shared_receipt_quota_includes_admitted_removal_and_count_recovers(self):
        payload = self.attempt()
        self.crash(payload, 'prepared')
        with mock.patch.object(vdl, 'MUTATION_ACTOR_RECEIPT_LIMIT', 1):
            response = self.client.post('/api/favorite/removeproto', json={
                'favorite': True, 'expected_revision': '0',
                'client_mutation_id': str(int(time.time() * 1000)) + '-' + secrets.token_hex(16)})
        self.assertEqual(response.status_code, 429)
        self.assertEqual(self.mutate(payload).status_code, 200)

    def test_old_journal_completion_retains_new_terminal_receipt_for_full_retention(self):
        payload = self.attempt()
        self.crash(payload, 'prepared')
        with vdl._db_lock, vdl.db() as conn:
            conn.execute('UPDATE removal_operations SET recorded_at = ? WHERE mutation_id = ?', (time.time() - 3 * 24 * 3600, payload['client_mutation_id']))
        result = self.mutate(payload)
        self.assertEqual(result.status_code, 200)
        with vdl._db_lock, vdl.db() as conn:
            vdl._prune_mutation_receipts(conn, time.time())
        self.assertEqual(self.receipt(payload).json, result.json)

    def test_crash_after_raced_retirement_restores_replacement_on_restart(self):
        payload = self.attempt()
        def checkpoint(phase, operation):
            if phase == 'before_retire':
                os.unlink(operation['source'])
                Path(operation['source']).write_bytes(b'replacement-at-retirement')
            elif phase == 'source_retired':
                raise RuntimeError('injected restart')
        with mock.patch.object(vdl, '_removal_checkpoint', side_effect=checkpoint):
            with self.assertRaisesRegex(RuntimeError, 'injected restart'):
                self.mutate(payload)
        self.assertFalse(os.path.exists(self.source))
        vdl.init_db()
        self.assertEqual(Path(self.source).read_bytes(), b'replacement-at-retirement')
        self.assertEqual(self.receipt(payload).status_code, 503)
        self.assertIsNotNone(vdl.db_get_download('removeproto'))

    def test_status_and_unrelated_rename_progress_during_removal(self):
        self.finished_file('unrelated', 'Neighbor.mp4')
        payload = self.attempt()
        rename_revision = self.client.get('/api/downloads/unrelated/editable-state').json['rename_revision']
        rename = {'client_mutation_id': str(int(time.time() * 1000)) + '-' + secrets.token_hex(16),
                  'expected_revision': rename_revision, 'filename': 'Changed'}
        held, release = threading.Event(), threading.Event()
        threads = {}
        headers = {'X-VDL-Async': '1'}

        def checkpoint(phase, _operation):
            if phase == 'prepared':
                threads['worker'] = threading.get_ident()
                self.assertFalse(vdl.has_request_context())
                held.set()
                self.assertTrue(release.wait(5))

        original_admit = vdl._admit_removal_mutation

        def admit(*args, **kwargs):
            threads['request'] = threading.get_ident()
            return original_admit(*args, **kwargs)

        def bounded_request(path, data=None):
            started = time.monotonic()
            if data is None:
                result = self.client.get(path, headers=headers)
            else:
                result = self.client.post(path, headers=headers, json=data)
            self.assertLess(time.monotonic() - started, 1)
            return result

        with (mock.patch.object(vdl, '_removal_checkpoint', side_effect=checkpoint),
              mock.patch.object(vdl, '_admit_removal_mutation', side_effect=admit)):
            try:
                deletion = bounded_request('/api/remove/removeproto', payload)
                self.assertEqual(deletion.status_code, 202, deletion.json)
                self.assertTrue(held.wait(2))
                self.assertNotEqual(threads['request'], threads['worker'])
                replay = bounded_request('/api/remove/removeproto', payload)
                self.assertEqual(replay.json['operation_id'], deletion.json['operation_id'])
                running = bounded_request(deletion.json['status_url'])
                self.assertEqual(running.status_code, 202)
                self.assertEqual(running.json['operation_status'], 'running')
                self.assertEqual(bounded_request('/api/current-downloads').status_code, 200)
                response = bounded_request('/api/rename/unrelated', rename)
                self.assertEqual(response.status_code, 202, response.json)
                deadline = time.monotonic() + 1
                while response.status_code == 202 and time.monotonic() < deadline:
                    time.sleep(0.01)
                    response = bounded_request(response.json['status_url'])
                self.assertEqual(response.status_code, 200, response.json)
                self.assertEqual(response.json['operation_status'], 'succeeded')
                self.assertEqual(response.json['filename'], 'Changed.mp4')
                self.assertTrue(Path(self.source).exists())
            finally:
                release.set()
        deadline = time.monotonic() + 3
        finished = bounded_request(deletion.json['status_url'])
        while finished.status_code == 202 and time.monotonic() < deadline:
            time.sleep(0.01)
            finished = bounded_request(deletion.json['status_url'])
        self.assertEqual(finished.status_code, 200, finished.json)
        self.assertFalse(Path(self.source).exists())

    def test_startup_discovers_admitted_command_after_lost_wake(self):
        payload = self.attempt()
        headers = {'X-VDL-Async': '1'}
        with mock.patch.object(vdl._command_dispatcher, 'wake'):
            accepted = self.client.post('/api/remove/removeproto', json=payload, headers=headers)
        self.assertEqual(accepted.status_code, 202)
        receipt_url = accepted.json['status_url']
        self.assertEqual(self.client.get(receipt_url, headers=headers).json['operation_status'], 'accepted')
        self.assertTrue(Path(self.source).exists())

        vdl.init_db()

        deadline = time.monotonic() + 3
        status = self.client.get(receipt_url, headers=headers)
        while status.status_code == 202 and time.monotonic() < deadline:
            time.sleep(0.01)
            status = self.client.get(receipt_url, headers=headers)
        self.assertEqual(status.status_code, 200, status.json)
        self.assertEqual(status.json['operation_status'], 'succeeded')
        replay = self.client.post('/api/remove/removeproto', json=payload, headers=headers)
        self.assertEqual(replay.json, status.json)
        self.assertFalse(Path(self.source).exists())
        with vdl.db() as conn:
            self.assertEqual(conn.execute('SELECT COUNT(*) FROM removal_operations').fetchone()[0], 1)

    def test_accepted_library_delete_excludes_media_before_inventory(self):
        self.finished_file('unrelated', 'Neighbor.mp4')
        payload = dict(self.attempt(), mode='library-delete')
        headers = {'X-VDL-Async': '1'}
        # A committed acceptance can outlive a process that never woke its worker.
        with mock.patch.object(vdl._command_dispatcher, 'wake'):
            accepted = self.client.post('/api/remove/removeproto', json=payload, headers=headers)
            self.assertEqual(accepted.status_code, 202, accepted.json)
            self.assertTrue(accepted.json['removal_accepted'])
            self.assertFalse(accepted.json['removed'])
            status = self.client.get(accepted.json['status_url'], headers=headers)
            self.assertEqual(status.status_code, 202, status.json)
            self.assertTrue(status.json['removal_accepted'])
            self.assertTrue(Path(self.source).exists())
            library = self.client.get('/api/library?include_order=true').json
            self.assertEqual([item['id'] for item in library['items']], ['unrelated'])
            for target, expected in [('removeproto', 404), ('unrelated', 206)]:
                with self.client.get(f'/api/file/{target}', headers={'Range': 'bytes=0-'},
                                     buffered=True) as media:
                    self.assertEqual(media.status_code, expected)
                    if expected == 206:
                        self.assertEqual(media.data, b'media')

        vdl.init_db()
        deadline = time.monotonic() + 3
        status = self.client.get(accepted.json['status_url'], headers=headers)
        while status.status_code == 202 and time.monotonic() < deadline:
            time.sleep(0.01)
            status = self.client.get(accepted.json['status_url'], headers=headers)
        self.assertEqual(status.status_code, 200, status.json)
        self.assertTrue(status.json['removal_accepted'])
        replay = self.client.post('/api/remove/removeproto', json=payload, headers=headers)
        self.assertEqual(replay.json, status.json)
        self.assertFalse(Path(self.source).exists())
        with vdl.db() as conn:
            self.assertEqual(conn.execute('SELECT COUNT(*) FROM removal_operations').fetchone()[0], 1)

    def test_accepted_library_delete_preserves_a_replacement_before_inventory(self):
        payload = dict(self.attempt(), mode='library-delete')
        headers = {'X-VDL-Async': '1'}
        with mock.patch.object(vdl._command_dispatcher, 'wake'):
            accepted = self.client.post('/api/remove/removeproto', json=payload, headers=headers)
            self.assertEqual(accepted.status_code, 202, accepted.json)
            replacement = Path(self.download_dir, 'Replacement.mp4')
            replacement.write_bytes(b'unrelated replacement')
            os.replace(replacement, self.source)

        vdl.init_db()
        deadline = time.monotonic() + 3
        status = self.client.get(accepted.json['status_url'], headers=headers)
        while status.json['operation_status'] in ('accepted', 'running') and time.monotonic() < deadline:
            time.sleep(0.01)
            status = self.client.get(accepted.json['status_url'], headers=headers)
        self.assertTrue(status.json['removal_accepted'])
        self.assertEqual(status.json['operation_status'], 'failed', status.json)
        self.assertFalse(status.json['removed'])
        self.assertEqual(Path(self.source).read_bytes(), b'unrelated replacement')
        self.assertEqual(self.operation(payload)['phase'], 'admitted')
        self.assertEqual(self.client.get('/api/library').json, [])
        self.assertEqual(self.client.get('/api/file/removeproto').status_code, 404)

    def test_library_delete_rejects_an_existing_accepted_rename(self):
        payload = dict(self.attempt(), mode='library-delete')
        headers = {'X-VDL-Async': '1'}
        state = self.client.get('/api/downloads/removeproto/editable-state').json
        rename = {
            'client_mutation_id': f'{int(time.time() * 1000)}-{secrets.token_hex(16)}',
            'expected_revision': state['rename_revision'],
            'filename': 'After rename',
        }
        with mock.patch.object(vdl._command_dispatcher, 'wake'):
            accepted = self.client.post('/api/rename/removeproto', json=rename, headers=headers)
            self.assertEqual(accepted.status_code, 202, accepted.json)
            rejected = self.client.post('/api/remove/removeproto', json=payload, headers=headers)
            self.assertEqual(rejected.status_code, 409, rejected.json)
            self.assertIsNone(self.operation(payload))
            self.assertEqual([item['id'] for item in self.client.get('/api/library').json], ['removeproto'])

        vdl._command_dispatcher.wake()
        deadline = time.monotonic() + 3
        status = self.client.get(accepted.json['status_url'], headers=headers)
        while status.status_code == 202 and time.monotonic() < deadline:
            time.sleep(0.01)
            status = self.client.get(accepted.json['status_url'], headers=headers)
        self.assertEqual(status.status_code, 200, status.json)
        self.assertEqual(status.json['display_filename'], 'After rename.mp4')
        self.assertEqual(Path(self.source).read_bytes(), b'admitted-media')

    def test_accepted_library_deletes_retire_shared_media_with_its_last_owner(self):
        alias = self.insert('shared-source')
        vdl.db_update_download(alias, status='finished', filename=self.source, output_dir=self.download_dir)
        headers = {'X-VDL-Async': '1'}
        operations = []
        with mock.patch.object(vdl._command_dispatcher, 'wake'):
            for target in ('removeproto', alias):
                payload = dict(self.attempt(target=target), mode='library-delete')
                accepted = self.client.post(f'/api/remove/{target}', json=payload, headers=headers)
                self.assertEqual(accepted.status_code, 202, accepted.json)
                operations.append(accepted.json['status_url'])
            self.assertTrue(Path(self.source).exists())
            self.assertEqual(self.client.get('/api/library').json, [])

        vdl._command_dispatcher.wake()
        deadline = time.monotonic() + 3
        for operation in operations:
            status = self.client.get(operation, headers=headers)
            while status.status_code == 202 and time.monotonic() < deadline:
                time.sleep(0.01)
                status = self.client.get(operation, headers=headers)
            self.assertEqual(status.json['operation_status'], 'succeeded', status.json)
        self.assertFalse(Path(self.source).exists())

    def test_accepted_library_delete_retains_history_and_receipt_after_cleanup_failure(self):
        payload = dict(self.attempt(), mode='library-delete')
        headers = {'X-VDL-Async': '1'}
        before = self.client.get('/api/history').json['items']
        with mock.patch.object(vdl, '_finish_removal_cleanup', side_effect=OSError('fixture cleanup failed')):
            accepted = self.client.post('/api/remove/removeproto', json=payload, headers=headers)
            self.assertEqual(accepted.status_code, 202, accepted.json)
            deadline = time.monotonic() + 3
            status = self.client.get(accepted.json['status_url'], headers=headers)
            while status.json['operation_status'] in ('accepted', 'running') and time.monotonic() < deadline:
                time.sleep(0.01)
                status = self.client.get(accepted.json['status_url'], headers=headers)
            self.assertEqual(status.json['operation_status'], 'interrupted', status.json)
            self.assertTrue(status.json['removal_accepted'])
            self.assertEqual(self.operation(payload)['phase'], 'done')
            self.assertEqual(self.client.get('/api/library').json, [])
            after = self.client.get('/api/history').json['items']
            self.assertEqual([item['id'] for item in after], [item['id'] for item in before])
            self.assertEqual(after[0]['media_state'], 'removed')

        vdl.init_db()
        self.assertEqual(self.operation(payload)['phase'], 'cleaned')

    def test_admission_limit_rejects_before_recording_a_receipt(self):
        self.finished_file('next', 'Next.mp4')
        first, second = self.attempt(), self.attempt(target='next')
        headers = {'X-VDL-Async': '1'}
        held, release = threading.Event(), threading.Event()

        def checkpoint(phase, _operation):
            if phase == 'prepared':
                held.set()
                self.assertTrue(release.wait(5))

        with (mock.patch.object(vdl.command_dispatch, 'ACTOR_LIMIT', 1),
              mock.patch.object(vdl, '_removal_checkpoint', side_effect=checkpoint)):
            try:
                accepted = self.client.post('/api/remove/removeproto', json=first, headers=headers)
                self.assertEqual(accepted.status_code, 202)
                self.assertTrue(held.wait(2))
                rejected = self.client.post('/api/remove/next', json=second, headers=headers)
                self.assertEqual(rejected.status_code, 429)
                self.assertEqual(rejected.json['code'], 'operation_limit')
                self.assertEqual(self.receipt(second).status_code, 404)
                self.assertIsNone(self.operation(second))
            finally:
                release.set()
        deadline = time.monotonic() + 3
        receipt = self.receipt(first)
        while receipt.status_code == 202 and time.monotonic() < deadline:
            time.sleep(0.01)
            receipt = self.receipt(first)
        self.assertEqual(receipt.status_code, 200)
        self.assertEqual(self.mutate(second, target='next').status_code, 200)

    def test_hardlink_alias_waits_for_the_owning_operation(self):
        alias = Path(self.download_dir, 'Alias.mp4')
        os.link(self.source, alias)
        self.insert('alias')
        vdl.db_update_download('alias', status='finished', filename=str(alias), output_dir=self.download_dir)
        first, second = self.attempt(), self.attempt(target='alias')
        headers = {'X-VDL-Async': '1'}
        held, release = threading.Event(), threading.Event()

        def checkpoint(phase, operation):
            if phase == 'prepared' and operation['target_id'] == 'removeproto':
                held.set()
                self.assertTrue(release.wait(5))

        with mock.patch.object(vdl, '_removal_checkpoint', side_effect=checkpoint):
            try:
                first_ack = self.client.post('/api/remove/removeproto', json=first, headers=headers)
                self.assertEqual(first_ack.status_code, 202)
                self.assertTrue(held.wait(2))
                second_ack = self.client.post('/api/remove/alias', json=second, headers=headers)
                self.assertEqual(second_ack.status_code, 202)
                with self.client.session_transaction() as browser_session:
                    key = (browser_session['user_id'], second['client_mutation_id'])
                with vdl._command_dispatcher.condition:
                    self.assertTrue(vdl._command_dispatcher.condition.wait_for(
                        lambda: key in vdl._command_dispatcher.resolved, timeout=1,
                    ))
                queued = self.client.get(second_ack.json['status_url'], headers=headers)
                self.assertEqual(queued.json['operation_status'], 'accepted')
                self.assertEqual(alias.read_bytes(), b'admitted-media')
            finally:
                release.set()
        for ack in (first_ack, second_ack):
            deadline = time.monotonic() + 3
            status = self.client.get(ack.json['status_url'], headers=headers)
            while status.status_code == 202 and time.monotonic() < deadline:
                time.sleep(0.01)
                status = self.client.get(ack.json['status_url'], headers=headers)
            self.assertEqual(status.json['operation_status'], 'succeeded', status.json)
        self.assertFalse(Path(self.source).exists())
        self.assertFalse(alias.exists())

    def test_rename_acknowledgement_supplies_immediately_usable_removal_generation(self):
        rename = self.client.post('/api/rename/removeproto', json={'filename': 'Renamed.mp4'})
        self.assertEqual(rename.status_code, 200)
        payload = self.attempt()
        # Production protocol carries the generation in the rename result.
        state = self.client.get('/api/downloads/removeproto/editable-state').json
        renamed = self.client.post('/api/rename/removeproto', json={
            'client_mutation_id': str(int(time.time() * 1000)) + '-' + secrets.token_hex(16),
            'expected_revision': state['rename_revision'], 'filename': 'RenamedAgain.mp4'})
        self.assertEqual(renamed.status_code, 200, renamed.json)
        payload['expected_revision'] = renamed.json['removal_revision']
        self.assertEqual(self.mutate(payload).status_code, 200)

    def test_unreadable_artifact_discovery_never_claims_complete_removal(self):
        payload = self.attempt()
        with mock.patch.object(vdl.os, 'scandir', side_effect=PermissionError('private directory')):
            result = self.mutate(payload)
        self.assertEqual(result.status_code, 503)
        self.assertIsNotNone(vdl.db_get_download('removeproto'))
        self.assertEqual(Path(self.source).read_bytes(), b'admitted-media')
        self.assertNotIn('private directory', str(result.json))

    def test_inaccessible_source_during_recovery_cannot_be_mistaken_for_absence(self):
        payload = self.attempt()
        self.crash(payload, 'anchored')
        with mock.patch.object(vdl, '_recover_removal_operation') as recover:
            self.assertEqual(self.receipt(payload).status_code, 503)
            recover.assert_not_called()
        original = vdl.os.lstat
        def inaccessible(path, *args, **kwargs):
            if os.fspath(path) == self.source:
                raise PermissionError('private source')
            return original(path, *args, **kwargs)
        with mock.patch.object(vdl.os, 'lstat', side_effect=inaccessible):
            result = self.mutate(payload)
        self.assertEqual(result.status_code, 503)
        self.assertIsNotNone(vdl.db_get_download('removeproto'))
        self.assertEqual(Path(self.source).read_bytes(), b'admitted-media')
        self.assertEqual(self.mutate(payload).status_code, 200)

    def test_inaccessible_cleanup_cannot_publish_cleaned_or_confirm_file_removal(self):
        payload = self.attempt()
        self.crash(payload, 'committed')
        retired = json.loads(self.operation(payload)['artifacts'])[0]['retired']
        original = vdl.os.lstat
        def inaccessible(path, *args, **kwargs):
            if os.fspath(path) == retired:
                raise PermissionError('private cleanup')
            return original(path, *args, **kwargs)
        with mock.patch.object(vdl.os, 'lstat', side_effect=inaccessible):
            result = self.mutate(payload)
        self.assertEqual(result.status_code, 503)
        self.assertEqual(self.operation(payload)['phase'], 'done')
        self.assertEqual(Path(retired).read_bytes(), b'admitted-media')
        self.assertEqual(self.mutate(payload).status_code, 200)

    def test_startup_cleans_only_committed_owned_bytes_after_actor_revocation_or_deletion(self):
        for action in ('revoked', 'deleted'):
            target = 'done-' + action
            path = self.finished_file(target, target + '.mp4')
            actor = vdl.db_create_user('cleanup-' + action, 'cleanup-password', 'normal')
            client = self.authenticated_client('cleanup-' + action, 'cleanup-password')
            payload = self.attempt(target=target)
            def checkpoint(phase, operation):
                if phase == 'committed':
                    raise RuntimeError('injected restart')
            with mock.patch.object(vdl, '_removal_checkpoint', side_effect=checkpoint):
                with self.assertRaisesRegex(RuntimeError, 'injected restart'):
                    self.mutate(payload, client, target)
            operation = self.operation(payload)
            owned = [item[name] for item in json.loads(operation['artifacts']) for name in ('anchor', 'retired')]
            self.assertTrue(all(os.path.exists(name) for name in owned))
            with vdl._db_lock, vdl.db() as conn:
                if action == 'revoked':
                    conn.execute('UPDATE users SET session_version = session_version + 1 WHERE id = ?', (actor['id'],))
                else:
                    conn.execute('DELETE FROM users WHERE id = ?', (actor['id'],))
            vdl.init_db()
            self.assertFalse(os.path.exists(path))
            self.assertTrue(all(not os.path.exists(name) for name in owned))
            self.assertEqual(self.operation(payload)['phase'], 'cleaned')
            self.assertEqual(self.receipt(payload, client).status_code, 401)

    def test_startup_retains_ambiguous_committed_hidden_bytes_after_actor_revocation(self):
        payload = self.attempt()
        self.crash(payload, 'committed')
        operation = self.operation(payload)
        item = json.loads(operation['artifacts'])[0]
        os.unlink(item['retired'])
        Path(item['retired']).write_bytes(b'unrelated-hidden')
        with vdl._db_lock, vdl.db() as conn:
            conn.execute("UPDATE users SET session_version = session_version + 1 WHERE username = 'admin'")
        vdl.init_db()
        self.assertEqual(Path(item['retired']).read_bytes(), b'unrelated-hidden')
        self.assertEqual(self.operation(payload)['phase'], 'done')
        self.assertEqual(self.receipt(payload).status_code, 401)


class UploadRemovalTest(AppCase):
    def remove_upload_during_thumbnail_publication(self, *, capture_temporary=False, replace_media=None):
        media = b'uploaded-video'
        frame = b'\xff\xd8generated-thumbnail\xff\xd9'
        start = self.client.post('/api/upload', json={'filename': 'Upload.mp4', 'filesize': len(media)})
        self.assertEqual(start.status_code, 202, start.json)
        upload_id = start.json['id']
        with mock.patch.object(vdl, 'inspect_uploaded_video', return_value='720p'):
            upload = self.client.put(f'/api/upload/{upload_id}', data=media,
                                     content_type='application/octet-stream')
        self.assertEqual(upload.status_code, 200, upload.json)
        entry = vdl.db_get_download(upload_id)
        self.assertEqual(entry['status'], 'finished')
        source = Path(entry['filename'])
        thumbnail = Path(vdl._thumbnail_path(entry))
        self.assertEqual(source.read_bytes(), media)
        self.assertFalse(thumbnail.exists())
        assets = vdl._get_asset_queue()
        capture_identity = vdl._removal_identity
        encoding = threading.Event()
        publish = threading.Event()
        temporary = None
        captured_temporary = False
        published = False

        def generate(_source, destination):
            nonlocal temporary
            temporary = Path(destination)
            temporary.write_bytes(frame)
            encoding.set()
            return publish.wait(5)

        def publish_after_capture(path):
            nonlocal captured_temporary, published
            identity = capture_identity(path)
            if temporary is not None and path == str(temporary):
                captured_temporary = True
            if path == str(source) and not published:
                # The inventory has already checked the absent dot-prefixed thumbnail.
                worker = generation or pool.submit(assets._step_thumbnail)
                publish.set()
                self.assertTrue(worker.result(timeout=5))
                self.assertTrue(thumbnail.is_file(), 'thumbnail publication did not complete')
                self.assertEqual(thumbnail.read_bytes(), frame)
                if replace_media is not None:
                    replacement = Path(self.download_dir, 'Replacement.mp4')
                    replacement.write_bytes(replace_media)
                    os.replace(replacement, source)
                published = True
            return identity

        with (ThreadPoolExecutor(max_workers=1) as pool,
              mock.patch.object(vdl, 'generate_video_thumbnail', side_effect=generate),
              mock.patch.object(vdl, '_removal_identity', side_effect=publish_after_capture)):
            generation = pool.submit(assets._step_thumbnail) if capture_temporary else None
            try:
                if capture_temporary:
                    self.assertTrue(encoding.wait(5), 'thumbnail encoding did not start')
                response = self.client.post(f'/api/remove/{upload_id}')
            finally:
                publish.set()

        self.assertTrue(published)
        self.assertEqual(captured_temporary, capture_temporary)
        self.assertFalse(temporary.exists())
        return upload_id, source, thumbnail, response

    def assert_upload_removed(self, upload_id, source, thumbnail, response):
        self.assertEqual(response.status_code, 200, response.json)
        self.assertEqual(response.json, {'id': upload_id, 'message': 'Removed'})
        self.assertIsNone(vdl.db_get_download(upload_id))
        self.assertFalse(source.exists())
        self.assertFalse(thumbnail.exists())

    def test_finished_upload_removal_includes_thumbnail_published_during_inventory(self):
        self.assert_upload_removed(*self.remove_upload_during_thumbnail_publication())

    def test_finished_upload_removal_accounts_for_thumbnail_temporary_move(self):
        result = self.remove_upload_during_thumbnail_publication(capture_temporary=True)
        self.assert_upload_removed(*result)

    def test_thumbnail_publication_does_not_hide_media_replacement(self):
        replacement = b'replacement-media'
        upload_id, source, thumbnail, response = self.remove_upload_during_thumbnail_publication(
            replace_media=replacement,
        )
        self.assertEqual(response.status_code, 409, response.json)
        self.assertEqual(response.json['error'], 'Files changed during removal; review the current state')
        self.assertIsNotNone(vdl.db_get_download(upload_id))
        self.assertEqual(source.read_bytes(), replacement)
        self.assertTrue(thumbnail.is_file())
        with vdl.db() as conn:
            self.assertIsNone(conn.execute('SELECT 1 FROM removal_operations WHERE target_id = ?',
                                           (upload_id,)).fetchone())
