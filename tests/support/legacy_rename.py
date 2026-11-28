import hashlib
import json
import os
import secrets
import time

import vdl


def legacy_admit(download_id, payload, *, username='admin'):
    """Seed a filesystem rename admitted by a server before Feature 0069."""
    source = vdl.db_get_download(download_id)['filename']
    stem = os.path.splitext(payload['filename'].strip())[0]
    destination = os.path.join(os.path.dirname(source), stem + os.path.splitext(source)[1])
    fingerprint = hashlib.sha256(json.dumps(
        ['POST', 'rename.set', download_id, payload['filename'], payload['expected_revision']],
        ensure_ascii=True, separators=(',', ':'), sort_keys=True,
    ).encode()).hexdigest()
    actor = vdl.db_get_user_by_username(username)
    identity = json.dumps(vdl._rename_identity(source))
    with vdl._db_lock, vdl.db() as conn:
        conn.execute(
            "INSERT INTO rename_operations(actor_id, mutation_id, target_id, fingerprint, "
            "actor_session_version, expected_revision, source, destination, anchor, identity, "
            "phase, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared', ?)",
            (actor['id'], payload['client_mutation_id'], download_id, fingerprint,
             actor['session_version'], payload['expected_revision'], source, destination,
             os.path.join(os.path.dirname(source), '.vdl-rename-' + secrets.token_hex(16) + '.source'),
             identity, time.time()),
        )
