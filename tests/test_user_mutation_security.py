"""Exercise account authority and cleanup at transaction boundaries."""
import os
import secrets
import time
from unittest import mock

import vdl
from tests.support.app_case import AppCase


class UserMutationSecurityTest(AppCase):
    def payload(self, revision, **changes):
        return {**changes, 'expected_revision': revision,
                'client_mutation_id': f'{int(time.time() * 1000)}-{secrets.token_hex(16)}'}

    def test_permission_loss_between_route_guard_and_transaction_blocks_every_writer(self):
        target = vdl.db_create_user('target', 'target-password', 'normal')
        original = vdl._execute_user_mutation
        for legacy in (False, True):
            for loss in ('demoted', 'suspended', 'password', 'removed'):
                with self.subTest(legacy=legacy, loss=loss):
                    username = f'actor-{legacy}-{loss}'
                    actor = vdl.db_create_user(username, 'actor-password', 'admin')
                    client = self.authenticated_client(username, 'actor-password')

                    def revoke(*args, **kwargs):
                        if loss == 'demoted':
                            vdl.db_update_user(actor['id'], role_name='normal')
                        elif loss == 'suspended':
                            vdl.db_update_user(actor['id'], suspended=True)
                        elif loss == 'password':
                            vdl.db_update_user(actor['id'], password='replacement-password')
                        else:
                            vdl.db_delete_user(actor['id'])
                        return original(*args, **kwargs)

                    changes = {'name': 'Unauthorized replacement'}
                    body = changes if legacy else self.payload(target['revision'], **changes)
                    with mock.patch.object(vdl, '_execute_user_mutation', side_effect=revoke):
                        response = client.patch(f"/api/users/{target['id']}", json=body)
                    self.assertIn(response.status_code, (401, 403), response.json)
                    self.assertEqual(vdl.db_get_user_by_id(target['id'])['name'], 'target')

    def test_receipt_lookup_rechecks_admin_role_after_request_authentication(self):
        actor = vdl.db_create_user('second-admin', 'actor-password', 'admin')
        client = self.authenticated_client('second-admin', 'actor-password')
        body = self.payload('0', username='receipt-target', password='target-password', role='normal')
        created = client.post('/api/users', json=body)
        self.assertEqual(created.status_code, 201, created.json)
        original = vdl._tag_actor

        def demote(connection):
            connection.execute('DELETE FROM user_roles WHERE user_id = ?', (actor['id'],))
            connection.execute('INSERT INTO user_roles(user_id,role_id) '
                               "SELECT ?,id FROM roles WHERE name='normal'", (actor['id'],))
            return original(connection)

        with mock.patch.object(vdl, '_tag_actor', side_effect=demote):
            response = client.get('/api/mutations/' + body['client_mutation_id'])
        self.assertIn(response.status_code, (403, 404), response.json)
        self.assertNotIn('receipt-target', response.get_data(as_text=True))

    def test_deletion_commit_survives_cleanup_failure_without_removing_media(self):
        owner = vdl.db_create_user('media-owner', 'owner-password', 'normal')
        owner_client = self.authenticated_client('media-owner', 'owner-password')
        vdl.db_insert_download('owned-video', 'https://fixture.invalid/video',
                               owner['id'], owner['username'])
        path = self.finished_file('owned-video', 'owned.mp4', b'preserved media')
        playlist = owner_client.post('/api/playlists', json={'name': 'Private playlist',
                                                           'download_ids': ['owned-video']})
        self.assertEqual(playlist.status_code, 201, playlist.json)
        body = self.payload(owner['revision'])
        with mock.patch.object(vdl, '_release_playback_sessions_for_user',
                               side_effect=RuntimeError('process exited after commit')):
            with self.assertRaisesRegex(RuntimeError, 'after commit'):
                self.client.delete(f"/api/users/{owner['id']}", json=body)
        self.assertIsNone(vdl.db_get_user_by_id(owner['id']))
        self.assertEqual(owner_client.get('/api/users').status_code, 401)
        self.assertTrue(os.path.isfile(path))
        self.assertIsNone(vdl.db_get_download('owned-video')['owner_user_id'])
        with vdl.db() as connection:
            self.assertIsNone(connection.execute('SELECT 1 FROM playlists WHERE id = ?',
                                                 (playlist.json['id'],)).fetchone())
        with mock.patch.object(vdl, '_release_playback_sessions_for_user') as release:
            receipt = self.client.get('/api/mutations/' + body['client_mutation_id'])
            replay = self.client.delete(f"/api/users/{owner['id']}", json=body)
        self.assertEqual(receipt.status_code, 200, receipt.json)
        self.assertEqual(replay.status_code, 200, replay.json)
        self.assertTrue(receipt.json['user']['removed'])
        release.assert_called_with(owner['id'])
        with open(path, 'rb') as media:
            self.assertEqual(media.read(), b'preserved media')

    def test_failure_before_deletion_commit_rolls_back_account_cleanup_and_receipt(self):
        target = vdl.db_create_user('rollback-target', 'target-password', 'normal')
        body = self.payload(target['revision'])
        original = vdl._db_delete_user

        def fail(connection, user_id):
            original(connection, user_id)
            raise RuntimeError('process exited before commit')

        with mock.patch.object(vdl, '_db_delete_user', side_effect=fail):
            with self.assertRaisesRegex(RuntimeError, 'before commit'):
                self.client.delete(f"/api/users/{target['id']}", json=body)
        self.assertIsNotNone(vdl.db_get_user_by_id(target['id']))
        self.assertEqual(self.client.get('/api/mutations/' + body['client_mutation_id']).status_code, 404)
        replay = self.client.delete(f"/api/users/{target['id']}", json=body)
        self.assertEqual(replay.status_code, 200, replay.json)
        self.assertTrue(replay.json['user']['removed'])

    def test_recovery_does_not_apply_a_second_password_change_after_a_newer_edit(self):
        target = vdl.db_create_user('password-target', 'target-password', 'normal')
        body = self.payload(target['revision'], password='first-replacement')
        changed = self.client.patch(f"/api/users/{target['id']}", json=body)
        self.assertEqual(changed.status_code, 200, changed.json)
        latest = vdl.db_update_user(target['id'], password='second-replacement', name='Newer name')
        before = vdl.db_get_user_by_id(target['id'])
        receipt = self.client.get('/api/mutations/' + body['client_mutation_id'])
        replay = self.client.patch(f"/api/users/{target['id']}", json=body)
        for response in (receipt, replay):
            self.assertEqual(response.status_code, 200, response.json)
            self.assertEqual(response.json['mutation']['outcome'], 'committed')
            self.assertEqual(response.json['mutation']['revision'], response.json['user']['revision'])
            self.assertNotIn('password', response.get_data(as_text=True).replace('password-target', 'target'))
        after = vdl.db_get_user_by_id(target['id'])
        self.assertEqual(after['password_hash'], before['password_hash'])
        self.assertEqual(after['session_version'], before['session_version'])
        self.assertEqual(after['revision'], latest['revision'])

    def test_recovery_releases_playback_only_after_database_lock_is_released(self):
        target = vdl.db_create_user('lock-target', 'target-password', 'normal')
        body = self.payload(target['revision'], suspended=True)
        endpoint = f"/api/users/{target['id']}"

        def release(user_id):
            acquired = vdl._db_lock.acquire(blocking=False)
            if acquired:
                vdl._db_lock.release()
            self.assertTrue(acquired, 'Playback cleanup must not invert playback/database lock ordering')

        with mock.patch.object(vdl, '_release_playback_sessions_for_user', side_effect=release):
            for response in (self.client.patch(endpoint, json=body),
                             self.client.patch(endpoint, json=body),
                             self.client.get('/api/mutations/' + body['client_mutation_id'])):
                self.assertEqual(response.status_code, 200, response.json)

    def test_old_suspension_recovery_does_not_release_restored_account_playback(self):
        target = vdl.db_create_user('restored-target', 'target-password', 'normal')
        body = self.payload(target['revision'], suspended=True)
        endpoint = f"/api/users/{target['id']}"
        self.assertEqual(self.client.patch(endpoint, json=body).status_code, 200)
        vdl.db_update_user(target['id'], suspended=False)
        with vdl._playback_sessions_lock:
            vdl._playback_sessions['restored-session'] = {'owner_user_id': target['id']}
        for response in (self.client.patch(endpoint, json=body),
                         self.client.get('/api/mutations/' + body['client_mutation_id'])):
            self.assertEqual(response.status_code, 200, response.json)
            with vdl._playback_sessions_lock:
                self.assertIn('restored-session', vdl._playback_sessions)
