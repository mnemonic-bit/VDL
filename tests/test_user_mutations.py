"""Account administration acknowledgements bind one authorized atomic change."""
import hashlib
import json
import secrets
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from unittest import mock

from werkzeug.security import check_password_hash

import vdl
from tests.support.app_case import AppCase


class UserMutationTest(AppCase):
    def attempt(self, user=None, created=None, **changes):
        return {'client_mutation_id': f'{int((time.time() if created is None else created) * 1000)}-{secrets.token_hex(16)}',
                'expected_revision': user['revision'] if user else '0', **changes}

    def create(self, **changes):
        return self.attempt(username='viewer', name='Viewer', password='viewer-password', role='normal', **changes)

    def member(self, username='viewer', role='normal'):
        return vdl.db_create_user(username, 'viewer-password', role)

    def receipt(self, body, client=None):
        return (client or self.client).get('/api/mutations/' + body['client_mutation_id'])

    def test_legacy_user_helpers_and_routes_preserve_session_version_fields(self):
        user = self.member()
        updated = vdl.db_update_user(user['id'], name='Updated viewer')
        listing = self.client.get('/api/users').json['users']
        patched = self.client.patch('/api/users/' + str(user['id']), json={'name': 'API update'}).json
        created = self.client.post('/api/users', json={
            'username': 'legacy-created', 'password': 'legacy-password', 'role': 'normal'}).json
        for snapshot in (user, updated, patched, created,
                         next(value for value in listing if value['id'] == user['id'])):
            self.assertIn('session_version', snapshot)
            self.assertNotIn('password_hash', snapshot)
        body = self.attempt(vdl.db_get_user_by_id(user['id']), name='Protocol update')
        response = self.client.patch('/api/users/' + str(user['id']), json=body)
        for snapshot in (response.json['user'], self.receipt(body).json['user']):
            self.assertNotIn('session_version', snapshot)
            self.assertNotIn('password_hash', snapshot)

    def test_create_canonical_acknowledgement_and_same_identity_recovery(self):
        capabilities = self.client.get('/api/client-capabilities').json
        self.assertEqual(capabilities['user_administration'], 1)
        self.assertTrue({'user.create', 'user.update', 'user.suspend', 'user.remove'} <= set(capabilities['actions']))
        body = self.create()
        response = self.client.post('/api/users', json=body)
        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.headers['Cache-Control'], 'no-store')
        user = response.json['user']
        self.assertEqual(user['username'], 'viewer')
        self.assertEqual(user['roles'], ['normal'])
        self.assertIsInstance(user['revision'], str)
        self.assertEqual(response.json['mutation'], {'id': body['client_mutation_id'],
            'domain': 'user-administration', 'revision': user['revision'], 'outcome': 'committed'})
        for replay in (self.receipt(body), self.client.post('/api/users', json=body)):
            self.assertEqual(replay.status_code, 201)
            self.assertEqual(replay.json['user'], user)
            self.assertEqual(replay.json['mutation'], response.json['mutation'])
        self.assertEqual(len(vdl.db_list_users()), 2)
        self.assertEqual(self.client.get('/api/users').headers['Cache-Control'], 'no-store')

    def test_simultaneous_create_replay_creates_one_account(self):
        body = self.create()
        clients = [self.authenticated_client() for _ in range(3)]
        barrier = threading.Barrier(3)
        def create(client):
            barrier.wait()
            return client.post('/api/users', json=body)
        with ThreadPoolExecutor(max_workers=3) as workers:
            responses = list(workers.map(create, clients))
        self.assertEqual([response.status_code for response in responses], [201] * 3)
        self.assertEqual(len({response.json['user']['id'] for response in responses}), 1)
        self.assertEqual(len(vdl.db_list_users()), 2)

    def test_update_password_suspend_and_restore_confirm_without_collection_read(self):
        user = self.member()
        viewer = self.authenticated_client('viewer', 'viewer-password')
        for changes in ({'username': 'renamed', 'name': 'Renamed viewer', 'role': 'admin'},
                        {'password': 'replacement-password'}, {'suspended': True}, {'suspended': False}):
            body = self.attempt(user, **changes)
            response = self.client.patch('/api/users/' + str(user['id']), json=body)
            self.assertEqual(response.status_code, 200)
            updated = response.json['user']
            self.assertGreater(int(updated['revision']), int(user['revision']))
            self.assertEqual(updated, self.receipt(body).json['user'])
            self.assertEqual(updated, self.client.patch('/api/users/' + str(user['id']), json=body).json['user'])
            user = updated
        self.assertTrue(check_password_hash(vdl.db_get_user_by_id(user['id'])['password_hash'], 'replacement-password'))
        self.assertEqual(viewer.get('/api/history').status_code, 401)
        self.assertFalse(user['suspended'])
        self.assertEqual(user['roles'], ['admin'])

    def test_stale_revision_conflicts_and_cannot_overwrite_newer_values(self):
        user = self.member()
        vdl.db_update_user(user['id'], name='Remote name')
        body = self.attempt(user, name='Stale local name')
        response = self.client.patch('/api/users/' + str(user['id']), json=body)
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json['mutation']['outcome'], 'conflicted')
        self.assertEqual(response.json['user']['name'], 'Remote name')
        self.assertEqual(self.receipt(body).status_code, 409)
        self.assertEqual(vdl.db_get_user_by_id(user['id'])['name'], 'Remote name')

    def test_receipts_retain_original_revision_after_later_changes(self):
        user = self.member()
        body = self.attempt(user, name='First change')
        response = self.client.patch('/api/users/' + str(user['id']), json=body)
        vdl.db_update_user(user['id'], name='Later remote change')
        for recovered in (self.receipt(body), self.client.patch('/api/users/' + str(user['id']), json=body)):
            self.assertEqual(recovered.json['user'], response.json['user'])
            self.assertEqual(recovered.json['mutation']['revision'], recovered.json['user']['revision'])
        self.assertEqual(vdl.db_get_user_by_id(user['id'])['name'], 'Later remote change')

    def test_competing_admins_cannot_lose_updates_or_remove_last_active_admin(self):
        user = self.member()
        clients = [self.authenticated_client() for _ in range(2)]
        bodies = [self.attempt(user, name=name) for name in ('First', 'Second')]
        barrier = threading.Barrier(2)
        def update(index):
            barrier.wait()
            return clients[index].patch('/api/users/' + str(user['id']), json=bodies[index])
        with ThreadPoolExecutor(max_workers=2) as workers:
            responses = list(workers.map(update, range(2)))
        self.assertEqual(sorted(response.status_code for response in responses), [200, 409])
        committed = next(response.json['user'] for response in responses if response.status_code == 200)
        self.assertEqual(vdl.db_get_user_by_id(user['id'])['name'], committed['name'])
        backup = self.member('backup', 'admin')
        backup_client = self.authenticated_client('backup', 'viewer-password')
        admin = vdl.db_get_user_by_username('admin')
        barrier = threading.Barrier(2)
        def demote(index):
            barrier.wait()
            target, client = ((backup, self.client), (admin, backup_client))[index]
            return client.patch('/api/users/' + str(target['id']), json=self.attempt(target, role='normal'))
        with ThreadPoolExecutor(max_workers=2) as workers:
            outcomes = list(workers.map(demote, range(2)))
        self.assertEqual(sum(response.status_code == 200 for response in outcomes), 1)
        self.assertEqual(len([row for row in vdl.db_list_users() if 'admin' in row['roles'] and not row['suspended']]), 1)

    def test_secret_fingerprint_binds_password_without_retaining_password_material(self):
        body = self.create()
        response = self.client.post('/api/users', json=body)
        user = response.json['user']
        with vdl.db() as conn:
            receipt = dict(conn.execute('SELECT * FROM mutation_receipts').fetchone())
        combined = json.dumps(receipt) + json.dumps(response.json) + json.dumps(self.receipt(body).json)
        for secret in ('viewer-password', 'password_hash', 'session_version', 'scrypt:'):
            self.assertNotIn(secret, combined)
        guessable = hashlib.sha256(json.dumps(['user.create', None, body],
            sort_keys=True, ensure_ascii=True, separators=(',', ':')).encode()).hexdigest()
        self.assertNotEqual(receipt['fingerprint'], guessable)
        different = dict(body, password='different-password')
        conflict = self.client.post('/api/users', json=different)
        self.assertEqual(conflict.status_code, 409)
        self.assertEqual(conflict.json['code'], 'mutation_id_conflict')
        self.assertTrue(check_password_hash(vdl.db_get_user_by_id(user['id'])['password_hash'], 'viewer-password'))

    def test_fingerprint_binds_action_target_and_expected_revision(self):
        user, other = self.member(), self.member('other')
        body = self.attempt(user, name='New name')
        endpoint = '/api/users/' + str(user['id'])
        self.client.patch(endpoint, json=body)
        for target, changed in ((user, dict(body, expected_revision='999')),
                                (other, body), (user, dict(body, name='Different name'))):
            response = self.client.patch('/api/users/' + str(target['id']), json=changed)
            self.assertEqual(response.status_code, 409)
            self.assertEqual(response.json['code'], 'mutation_id_conflict')
        reused = self.client.post('/api/extension/pairing-codes', json={
            'client_mutation_id': body['client_mutation_id'], 'expected_revision': '0'})
        self.assertEqual(reused.status_code, 409)

    def test_validation_rejections_have_nonsecret_receipts(self):
        user = self.member()
        cases = ({'password': 'short'}, {'username': ''}, {'name': ''},
                 {'role': 'absent'}, {'role': 3}, {'suspended': 'true'},
                 {'unsupported': True}, {}, {'password': None})
        for changes in cases:
            with self.subTest(changes=changes):
                body = self.attempt(user, **changes)
                response = self.client.patch('/api/users/' + str(user['id']), json=body)
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.json['mutation']['outcome'], 'rejected')
                if changes and next(iter(changes)) in {'password', 'username', 'name', 'role', 'suspended'}:
                    self.assertIn(next(iter(changes)), response.json['field_errors'])
                self.assertEqual(self.receipt(body).status_code, 400)
        body = self.attempt(username='viewer', password='viewer-password')
        duplicate = self.client.post('/api/users', json=body)
        self.assertEqual(duplicate.status_code, 400)
        self.assertEqual(self.receipt(body).status_code, 400)
        self.assertIsNone(duplicate.json['user'])
        self.assertIn('username', duplicate.json['field_errors'])

    def test_invalid_identifiers_revisions_and_expired_attempts_do_not_mutate(self):
        user = self.member()
        for extra in ({'client_mutation_id': 'invalid'}, {'expected_revision': 1},
                      {'expected_revision': '-1'}, {'expected_revision': '01'}):
            body = self.attempt(user, name='Forbidden', **extra)
            self.assertEqual(self.client.patch('/api/users/' + str(user['id']), json=body).status_code, 400)
        for created in (time.time() - vdl.MUTATION_REPLAY_SECONDS - 10, time.time() + 360):
            body = self.attempt(user, created=created, name='Expired')
            self.assertEqual(self.client.patch('/api/users/' + str(user['id']), json=body).status_code, 400)
        self.assertEqual(vdl.db_get_user_by_id(user['id'])['name'], 'viewer')
        body = self.attempt(user, created=time.time() - vdl.MUTATION_REPLAY_SECONDS - 10)
        self.assertTrue(self.receipt(body).json['final'])

    def test_shared_quotas_block_new_changes_but_allow_existing_receipt_replay(self):
        body = self.create()
        response = self.client.post('/api/users', json=body)
        user = response.json['user']
        for quota in ('MUTATION_ACTOR_RECEIPT_LIMIT', 'MUTATION_ACTOR_MINUTE_LIMIT'):
            with mock.patch.object(vdl, quota, 1):
                rejected = self.client.patch('/api/users/' + str(user['id']), json=self.attempt(user, name='Blocked'))
                self.assertEqual(rejected.status_code, 429)
                self.assertEqual(rejected.json['code'], 'mutation_limit')
                self.assertEqual(self.client.post('/api/users', json=body).status_code, 201)
        self.assertEqual(vdl.db_get_user_by_id(user['id'])['name'], 'Viewer')

    def test_restart_preserves_revision_fingerprint_and_replay_identity(self):
        body = self.create()
        response = self.client.post('/api/users', json=body)
        vdl.init_db()
        replay = self.client.post('/api/users', json=body)
        self.assertEqual(replay.status_code, 201)
        self.assertEqual(replay.json['user'], response.json['user'])
        self.assertEqual(len(vdl.db_list_users()), 2)

    def test_remove_tombstone_replays_and_deleted_ids_are_not_reused(self):
        user = self.member()
        body = self.attempt(user)
        response = self.client.delete('/api/users/' + str(user['id']), json=body)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json['user'], {'id': user['id'], 'revision': str(int(user['revision']) + 1), 'removed': True})
        replacement = self.member('replacement')
        self.assertNotEqual(user['id'], replacement['id'])
        for recovered in (self.receipt(body), self.client.delete('/api/users/' + str(user['id']), json=body)):
            self.assertEqual(recovered.json['user'], response.json['user'])
        self.assertIsNotNone(vdl.db_get_user_by_id(replacement['id']))

    def test_creation_and_update_receipts_do_not_restore_removed_accounts(self):
        body = self.create()
        user = self.client.post('/api/users', json=body).json['user']
        vdl.db_delete_user(user['id'])
        self.assertEqual(self.receipt(body).status_code, 404)
        self.assertEqual(self.client.post('/api/users', json=body).status_code, 404)
        self.assertIsNone(vdl.db_get_user_by_id(user['id']))

    def test_self_guards_last_admin_and_protocol_session_invalidation(self):
        admin = vdl.db_get_user_by_username('admin')
        for method, changes in (('delete', {}), ('patch', {'suspended': True}), ('patch', {'role': 'normal'})):
            body = self.attempt(admin, **changes)
            response = getattr(self.client, method)('/api/users/' + str(admin['id']), json=body)
            self.assertEqual(response.status_code, 400)
        self.member('backup-admin', 'admin')
        body = self.attempt(admin, role='normal')
        response = self.client.patch('/api/users/' + str(admin['id']), json=body)
        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.json['session_invalidated'])
        self.assertEqual(self.client.get('/api/users').status_code, 401)

    def test_legacy_self_demotion_retains_authenticated_normal_session(self):
        admin = vdl.db_get_user_by_username('admin')
        self.member('backup-admin', 'admin')
        response = self.client.patch('/api/users/' + str(admin['id']), json={'role': 'normal'})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json['roles'], ['normal'])
        self.assertIn('session_version', response.json)
        self.assertEqual(self.client.get('/api/history').status_code, 200)
        self.assertEqual(self.client.get('/api/users').status_code, 403)

    def test_self_password_change_invalidates_protocol_session(self):
        admin = vdl.db_get_user_by_username('admin')
        body = self.attempt(admin, password='new-admin-password')
        response = self.client.patch('/api/users/' + str(admin['id']), json=body)
        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.json['session_invalidated'])
        self.assertEqual(self.client.get('/api/history').status_code, 401)
        self.assertEqual(self.authenticated_client(password='new-admin-password').get('/api/history').status_code, 200)

    def test_create_and_receipt_roll_back_together_before_commit(self):
        body = self.create()
        original = vdl._public_user
        def fail_after_create(user):
            if user['username'] == 'viewer':
                raise RuntimeError('injected before commit')
            return original(user)
        with mock.patch.object(vdl, '_public_user', side_effect=fail_after_create):
            with self.assertRaisesRegex(RuntimeError, 'injected'):
                self.client.post('/api/users', json=body)
        self.assertIsNone(vdl.db_get_user_by_username('viewer'))
        self.assertEqual(self.receipt(body).status_code, 404)
        self.assertEqual(self.client.post('/api/users', json=body).status_code, 201)

    def test_cross_origin_and_non_json_requests_are_rejected(self):
        body = self.create()
        self.assertEqual(self.client.post('/api/users', json=body,
            headers={'Origin': 'https://attacker.invalid'}).status_code, 403)
        self.assertEqual(self.client.post('/api/users', data='{}').status_code, 415)
        self.assertEqual(self.client.post('/api/users', json=[]).status_code, 400)
        self.assertEqual(self.client.post('/api/users', json=dict(body, extra='x' * 20000)).status_code, 413)

    def test_unknown_target_and_foreign_actor_receipts_do_not_disclose_users(self):
        body = self.create()
        self.client.post('/api/users', json=body)
        self.member('another-admin', 'admin')
        other = self.authenticated_client('another-admin', 'viewer-password')
        self.assertEqual(self.receipt(body, other).status_code, 404)
        missing = self.attempt({'revision': '0'}, name='No target')
        self.assertEqual(self.client.patch('/api/users/9999', json=missing).status_code, 404)
