"""Persistent preparation of Library thumbnails and requested preview sequences."""
import glob
import errno
import json
import logging
import os
import sqlite3
import threading
import time
import uuid
from contextlib import contextmanager, nullcontext
from datetime import datetime, timezone
from preview_jobs import PreviewJobs, PreviewUnavailable
from preview_maintenance import PreviewMaintenance
from cache_retirement import CacheRetirement


logger = logging.getLogger(__name__)


class RegistrationBusy(Exception):
    pass


class AssetQueue:
    BATCH_SIZE = 100
    RECONCILE_SECONDS = 0.05
    MAX_TABS = 256
    DEMAND_SECONDS = 60
    RETRY_DELAYS = (30, 300)
    MAX_PREVIEW_WORKER_FAILURES = 3

    def __init__(self, *, db, db_lock, get_entry, eligible, asset_path,
                 generate, versions, notify=None, clock=time.time, confined=None,
                 notify_maintenance=None, validate=None, legacy_path=None,
                 monotonic=time.monotonic, log_level=None):
        self.db = db
        self.db_lock = db_lock
        self.get_entry = get_entry
        self.eligible = eligible
        self.asset_path = asset_path
        self.generate = generate
        self.versions = dict(versions)
        self.notify = notify or (lambda ids: None)
        self.clock = clock
        self.monotonic = monotonic
        self.log_level = log_level
        self.confined = confined or (lambda path: True)
        self.validate = validate or (lambda kind, path: self._nonempty(path))
        self.legacy_path = legacy_path or self._legacy_path
        self.notify_maintenance = notify_maintenance or (lambda: None)
        self.cache_retirement = CacheRetirement(self)
        self.maintenance = PreviewMaintenance(self)
        self.previews = PreviewJobs(self)
        self._shutdown = False
        self._maintenance_changed = False
        # Removal uses the same order: publication guard, then database lock.
        self.publication_lock = threading.RLock()
        self._publication_scopes_lock = threading.Lock()
        self._publication_scopes = {}
        self._generation_lock = threading.Lock()
        self._thumbnail_generation_lock = threading.Lock()
        self._service_lock = threading.Lock()
        self._wake = threading.Event()
        self._thumbnail_wake = threading.Event()
        self._stop = threading.Event()
        self._recovered = threading.Event()
        self._preview_running = threading.Event()
        self._thread = None
        self._thumbnail_thread = None
        self._foreground_count = 0
        self._scan_cursor = 0
        self._scan_done = False
        self._deferred_failures = {}
        self._pending_registrations = {}
        self._pending_registration_lock = threading.Lock()

    def _wake_workers(self):
        self._wake.set()
        self._thumbnail_wake.set()

    def request_thumbnail_registration(self, download_ids):
        with self._pending_registration_lock:
            for download_id in download_ids:
                if len(self._pending_registrations) >= self.BATCH_SIZE * 10:
                    break
                self._pending_registrations[download_id] = None
        self._thumbnail_wake.set()

    def _register_requested_thumbnails(self):
        with self._pending_registration_lock:
            pending = list(self._pending_registrations)[:self.BATCH_SIZE]
            for download_id in pending:
                self._pending_registrations.pop(download_id)
            remaining = bool(self._pending_registrations)
        for download_id in pending:
            entry = self.get_entry(download_id)
            if entry is not None:
                self._register_thumbnail(entry)
        return remaining

    @staticmethod
    def init_schema(conn):
        conn.executescript("""
            CREATE TABLE IF NOT EXISTS generated_assets (
                sequence INTEGER PRIMARY KEY AUTOINCREMENT,
                download_id TEXT NOT NULL REFERENCES downloads(id) ON DELETE CASCADE,
                kind TEXT NOT NULL CHECK(kind IN ('thumbnail', 'montage')),
                version INTEGER NOT NULL,
                source TEXT NOT NULL,
                state TEXT NOT NULL CHECK(state IN ('queued','running','ready','failed')),
                attempts INTEGER NOT NULL DEFAULT 0,
                retry_at REAL NOT NULL DEFAULT 0,
                failure TEXT NOT NULL DEFAULT '',
                token TEXT,
                temporary_path TEXT,
                UNIQUE(download_id,kind,version)
            );
            CREATE INDEX IF NOT EXISTS generated_assets_dispatch
                ON generated_assets(state,retry_at,sequence);
            CREATE TABLE IF NOT EXISTS asset_invalidations (
                download_id TEXT PRIMARY KEY REFERENCES downloads(id) ON DELETE CASCADE,
                provisional INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS asset_demand_tabs (
                owner TEXT NOT NULL,
                tab TEXT NOT NULL,
                revision INTEGER NOT NULL,
                signature TEXT NOT NULL,
                changed INTEGER NOT NULL,
                touched REAL NOT NULL,
                PRIMARY KEY(owner,tab)
            );
            CREATE TABLE IF NOT EXISTS asset_demands (
                owner TEXT NOT NULL,
                tab TEXT NOT NULL,
                download_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                tier INTEGER NOT NULL,
                position INTEGER NOT NULL,
                PRIMARY KEY(owner,tab,download_id,kind),
                FOREIGN KEY(owner,tab) REFERENCES asset_demand_tabs(owner,tab) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS legacy_preview_demand
                ON asset_demands(download_id) WHERE kind='montage' AND tier=2;
            CREATE TABLE IF NOT EXISTS pending_generation_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp TEXT NOT NULL,
                download_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                version INTEGER NOT NULL,
                queue_wait_ms INTEGER NOT NULL,
                computation_ms INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS pending_generation_log_expiry
                ON pending_generation_logs(rtrim(timestamp, 'Z'));
        """)

        if 'provisional' not in {row[1] for row in conn.execute('PRAGMA table_info(asset_invalidations)')}:
            conn.execute('ALTER TABLE asset_invalidations ADD COLUMN provisional INTEGER NOT NULL DEFAULT 0')
        PreviewJobs.init_schema(conn)
        PreviewMaintenance.init_schema(conn)
        CacheRetirement.init_schema(conn)

        for table, fields in (
            ('generated_assets', {'queued_at': 'REAL', 'queue_wait': 'REAL NOT NULL DEFAULT 0'}),
            ('preview_jobs', {'queued_at': 'REAL', 'queue_wait': 'REAL NOT NULL DEFAULT 0'}),
            ('preview_publications', {'queue_wait': 'REAL', 'computation_ms': 'INTEGER'}),
        ):
            columns = {row[1] for row in conn.execute(f'PRAGMA table_info({table})')}
            for name, definition in fields.items():
                if name not in columns:
                    conn.execute(f'ALTER TABLE {table} ADD COLUMN {name} {definition}')

    def _legacy_path(self, entry, kind, version):
        path = self.asset_path(entry, kind)
        current = self.versions[kind]
        return path.replace(f"preview-v{current}.", f"preview-v{version}.")

    def delivery(self, entry, identity=None, lease=False, *, authorize=None):
        return self.maintenance.delivery(entry, identity=identity, lease=lease, authorize=authorize)

    def request_preview(self, entry, *, direct=False, authorize=None):
        return self.previews.request(entry, direct=direct, authorize=authorize)

    def maintenance_status(self):
        return self.previews.status()

    def preview_worker_running(self):
        return self._preview_running.is_set() and not self._stop.is_set()

    def system_logs(self, **kwargs):
        return self.maintenance.logs(**kwargs)

    def _maintenance_hint(self, *, changed=False):
        if not changed and not self._maintenance_changed:
            return
        self._maintenance_changed = False
        try:
            self.notify_maintenance()
        except Exception:
            pass

    @staticmethod
    def _identity(path):
        return AssetQueue._stat_identity(os.stat(path))

    @staticmethod
    def _stat_identity(info):
        return json.dumps([info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns])

    @staticmethod
    def _nonempty(path):
        try:
            return bool(path and os.path.isfile(path) and os.path.getsize(path) > 0)
        except OSError:
            return False

    @staticmethod
    def _remove(path):
        if not path:
            return
        try:
            os.remove(path)
        except OSError:
            pass

    def _resolve(self, download_id):
        return self._source(self.get_entry(download_id))

    def _source(self, entry):
        if entry is None or not self.eligible(entry):
            return None
        try:
            identity = self._identity(entry['filename'])
        except (OSError, KeyError, TypeError):
            return None
        return entry, identity

    def _discard_ineligible_thumbnail(self, download_id):
        with self.db() as conn:
            # Removal may have moved the media while its journal still owns the sidecar.
            if conn.execute('SELECT 1 FROM asset_invalidations WHERE download_id=?', (download_id,)).fetchone():
                return
        entry = self.get_entry(download_id)
        if entry is not None:
            path = self.asset_path(entry, 'thumbnail')
            if path and self.confined(path):
                self._remove(path)
        with self.db_lock, self.db() as conn:
            conn.execute("DELETE FROM generated_assets WHERE download_id=? AND kind='thumbnail'",
                         (download_id,))

    @contextmanager
    def _registration_lock(self, blocking, lock=None):
        lock = lock or self.db_lock
        acquired = lock.acquire(blocking=blocking)
        if not acquired:
            raise RegistrationBusy()
        try:
            yield
        finally:
            lock.release()

    @contextmanager
    def publication_scope(self, download_id, *, blocking=True):
        # Sidecar names are scoped by download ID. Share a lock only while
        # there are active users or waiters for that ID.
        with self._publication_scopes_lock:
            scope = self._publication_scopes.setdefault(download_id, [threading.RLock(), 0])
            scope[1] += 1
        try:
            with self._registration_lock(blocking, scope[0]):
                yield
        finally:
            with self._publication_scopes_lock:
                scope[1] -= 1
                if scope[1] == 0:
                    del self._publication_scopes[download_id]

    def _register_thumbnail(self, entry, *, blocking=True):
        download_id = entry['id']
        kind = 'thumbnail'
        version = self.versions[kind]
        with self.publication_scope(download_id, blocking=blocking):
            resolved = self._resolve(download_id)
            if resolved is None:
                if blocking:
                    self._discard_ineligible_thumbnail(download_id)
                return {}
            current, identity = resolved
            path = self.asset_path(current, kind)
            exists = self._nonempty(path)
            with self.db() as conn:
                if conn.execute('SELECT 1 FROM asset_invalidations WHERE download_id=?',
                                (download_id,)).fetchone():
                    return {}
                records = conn.execute('SELECT * FROM generated_assets WHERE download_id=? AND kind=?',
                                       (download_id, kind)).fetchall()
            if any(row['source'] != identity for row in records):
                self._remove(path)
                exists = False
            with self._registration_lock(blocking), self.db() as conn:
                if conn.execute('SELECT 1 FROM asset_invalidations WHERE download_id=?',
                                (download_id,)).fetchone():
                    return {}
                if any(row['version'] != version or row['source'] != identity for row in records):
                    conn.execute('DELETE FROM generated_assets WHERE download_id=? AND kind=? '
                                 'AND (version<>? OR source<>?)', (download_id, kind, version, identity))
                row = next((row for row in records if row['version'] == version and row['source'] == identity), None)
                if row is None:
                    state = 'ready' if exists else 'queued'
                    conn.execute('INSERT INTO generated_assets (download_id,kind,version,source,state,queued_at) '
                                 'VALUES (?,?,?,?,?,?)',
                                 (download_id, kind, version, identity, state,
                                  self.clock() if state == 'queued' else None))
                else:
                    state = row['state']
                    if state == 'queued' and row['attempts'] == 0 and exists:
                        state = 'ready'
                    elif state == 'ready' and not exists:
                        state = 'failed' if row['attempts'] >= 3 else 'queued'
                    if state != row['state']:
                        conn.execute('UPDATE generated_assets SET state=?,retry_at=0,queue_wait=0,queued_at=? '
                                     'WHERE sequence=?',
                                     (state, self.clock() if state == 'queued' else None, row['sequence']))
            if blocking:
                self.cache_retirement.discover(current)
        self._thumbnail_wake.set()
        return {'thumbnail': state}

    def register(self, entry, *, blocking=True):
        """Register the static thumbnail and report passive preview readiness."""
        result = self._register_thumbnail(entry, blocking=blocking)
        if result:
            result['montage'] = self.readiness_many([entry]).get(entry['id'], {}).get('montage', 'pending')
        return result

    def readiness(self, entry):
        return self.register(entry)

    def readiness_many(self, entries, *, include_delivery=False, observed_sources=None):
        """Read a collection's readiness with one database snapshot and no writes."""
        entries = list(entries)
        result = {}
        with self.db() as conn:
            records = {}
            jobs = {}
            deliveries = {}
            invalidated = set()
            previews = {}
            conn.execute('BEGIN')
            for offset in range(0, len(entries), self.BATCH_SIZE):
                ids = [entry['id'] for entry in entries[offset:offset + self.BATCH_SIZE]]
                placeholders = ','.join('?' for _ in ids)
                for row in conn.execute('SELECT * FROM generated_assets WHERE download_id IN (' + placeholders + ')', ids):
                    records.setdefault(row['download_id'], []).append(row)
                for row in conn.execute('SELECT * FROM preview_deliveries WHERE download_id IN (' + placeholders + ')', ids):
                    deliveries.setdefault(row['download_id'], []).append(row)
                for row in conn.execute('SELECT * FROM preview_jobs WHERE version=? AND download_id IN (' + placeholders + ')',
                                        (self.versions['montage'], *ids)):
                    jobs[(row['download_id'], row['source'])] = row
                for row in conn.execute('SELECT id,preview_state FROM downloads WHERE id IN (' + placeholders + ')', ids):
                    previews[row['id']] = row['preview_state']
                invalidated.update(row[0] for row in conn.execute('SELECT download_id FROM asset_invalidations WHERE download_id IN (' + placeholders + ')', ids))
        for entry in entries:
            download_id = entry['id']
            empty = {'available': False, 'current': False, 'identity': None}
            states = {}
            if observed_sources is not None and download_id not in invalidated:
                known = records.get(download_id, [])
                candidates = deliveries.get(download_id, [])
                source = observed_sources.get(download_id)
                version = self.versions['thumbnail']
                thumbnail = next((row for row in known if row['kind'] == 'thumbnail' and row['version'] == version
                                  and (source is None or row['source'] == source)), None)
                states['thumbnail'] = thumbnail['state'] if thumbnail is not None else 'queued'
                selected = self.maintenance._select(
                    [row for row in candidates if source is None or row['source'] == source]
                )
                source = source or selected.get('source') or (thumbnail['source'] if thumbnail is not None else None)
                job = jobs.get((download_id, source))
                states['montage'] = ('ready' if selected['current'] else
                                     self.previews.state(job, selected if selected['available'] else None))
                if include_delivery:
                    states['montage_delivery'] = selected
                result[download_id] = states
                continue
            resolved = None if download_id in invalidated else self._source(entry)
            if resolved is None:
                previous = previews.get(download_id, 'pending')
                if previous != 'pending':
                    states['montage'] = previous if previous != 'ready' else 'unavailable'
                if not states:
                    continue
                selected = empty
            else:
                _, source = resolved
                known = records.get(download_id, [])
                version = self.versions['thumbnail']
                row = next((item for item in known if item['kind'] == 'thumbnail' and item['version'] == version), None)
                valid = self._nonempty(self.asset_path(entry, 'thumbnail'))
                if row is None:
                    state = 'ready' if valid else 'queued'
                elif row['source'] != source:
                    state = 'queued'
                elif row['state'] == 'ready' and not valid:
                    state = 'failed' if row['attempts'] >= 3 else 'queued'
                elif row['state'] == 'queued' and row['attempts'] == 0 and valid:
                    state = 'ready'
                else:
                    state = row['state']
                states['thumbnail'] = state
                selected = self.maintenance.delivery_metadata(entry, source, known, deliveries.get(download_id, []))
                job = jobs.get((download_id, source))
                states['montage'] = ('ready' if selected['current'] else
                                     self.previews.state(job, selected if selected['available'] else None))
            if include_delivery:
                states['montage_delivery'] = selected
            result[download_id] = states
        return result

    def cached_thumbnail_ready(self, conn, entry):
        """Check provenance for an already-open thumbnail without registering work."""
        download_id = entry['id']
        if conn.execute('SELECT 1 FROM asset_invalidations WHERE download_id=?',
                        (download_id,)).fetchone():
            return False
        try:
            source = self._identity(entry['filename'])
        except OSError:
            return False
        records = conn.execute("SELECT version,source,state,attempts FROM generated_assets "
                               "WHERE download_id=? AND kind='thumbnail'", (download_id,)).fetchall()
        # Registration can discard a sidecar when an earlier record belongs
        # to a different source. Leave that decision to the serialized path.
        if any(row['source'] != source for row in records):
            return False
        current = next((row for row in records if row['version'] == self.versions['thumbnail']), None)
        return (current is None or current['state'] == 'ready'
                or (current['state'] == 'queued' and current['attempts'] == 0))

    def invalidate(self, ids, *, conn=None, preserve_cached=False):
        """Block re-registration before deleting media and its owned sidecars."""
        ids = list(dict.fromkeys(ids))
        with self.publication_lock:
            with (self.db_lock if conn is None else nullcontext()):
                with (self.db() if conn is None else nullcontext(conn)) as connection:
                    for download_id in ids:
                        connection.execute('INSERT OR IGNORE INTO asset_invalidations (download_id, provisional) '
                                           'SELECT id, ? FROM downloads WHERE id=?', (int(preserve_cached), download_id))
                        active = connection.execute(
                            "SELECT * FROM preview_jobs WHERE download_id=? AND state IN ('queued','generating')",
                            (download_id,),
                        ).fetchall()
                        for job in active:
                            self.maintenance.log_outcome(connection, job, 'unavailable', 'source_ineligible')
                            self._maintenance_changed = True
                        self.previews.set_state(connection, download_id, 'unavailable' if active else 'pending', None)
                        connection.execute('DELETE FROM preview_jobs WHERE download_id=?', (download_id,))
                        connection.execute('DELETE FROM preview_publications WHERE download_id=?', (download_id,))
                        connection.execute('DELETE FROM asset_demands WHERE download_id=?',
                                           (download_id,))
                        if preserve_cached:
                            # Removal can still lose authorization before retirement.
                            connection.execute("DELETE FROM generated_assets WHERE download_id=? AND state!='ready'",
                                               (download_id,))
                        else:
                            connection.execute('UPDATE asset_invalidations SET provisional=0 WHERE download_id=?',
                                               (download_id,))
                            connection.execute('DELETE FROM preview_deliveries WHERE download_id=?', (download_id,))
                            connection.execute('DELETE FROM generated_assets WHERE download_id=?', (download_id,))
        self._wake_workers()

    def replace_demand(self, owner, tab, revision, ids, hovered=None, *, renew=True):
        """Replace one authenticated tab's temporary demand, rejecting stale revisions."""
        owner = str(owner)
        ids = list(dict.fromkeys(ids))
        if (len(owner) > 512 or not isinstance(tab, str) or not 1 <= len(tab) <= 128
                or isinstance(revision, bool) or not isinstance(revision, int)
                or not 0 <= revision <= 9007199254740991 or len(ids) > 200
                or any(not isinstance(value, str) or len(value) > 128 for value in ids)
                or (hovered is not None and hovered not in ids)):
            raise ValueError('Invalid asset demand')
        signature = json.dumps([ids, hovered], separators=(',', ':'))
        now = self.clock()
        with self.db_lock, self.db() as conn:
            # Keep revision tombstones for cleared tabs until their normal TTL.
            conn.execute('DELETE FROM asset_demand_tabs WHERE touched<=?',
                         (now - self.DEMAND_SECONDS,))
            old = conn.execute('SELECT * FROM asset_demand_tabs WHERE owner=? AND tab=?',
                               (owner, tab)).fetchone()
            if old is not None and revision <= old['revision']:
                return False
            if not renew:
                if old is None:
                    return False
                # Readiness reconciliation is passive: retain the original
                # demand and expiry even when a slow response observes a new view.
                conn.execute('UPDATE asset_demand_tabs SET revision=? WHERE owner=? AND tab=?',
                             (revision, owner, tab))
                return True
            maximum = conn.execute('SELECT COALESCE(MAX(changed),0) FROM asset_demand_tabs').fetchone()[0]
            changed = old['changed'] if old is not None and old['signature'] == signature else maximum + 1
            if old is None:
                count = conn.execute('SELECT COUNT(*) FROM asset_demand_tabs').fetchone()[0]
                if count >= self.MAX_TABS:
                    conn.execute('DELETE FROM asset_demand_tabs WHERE rowid IN '
                                 '(SELECT rowid FROM asset_demand_tabs ORDER BY touched LIMIT 1)')
            conn.execute('INSERT INTO asset_demand_tabs(owner,tab,revision,signature,changed,touched) '
                         'VALUES (?,?,?,?,?,?) ON CONFLICT(owner,tab) DO UPDATE SET '
                         'revision=excluded.revision,signature=excluded.signature,'
                         'changed=excluded.changed,touched=excluded.touched',
                         (owner, tab, revision, signature, changed, now))
            conn.execute('DELETE FROM asset_demands WHERE owner=? AND tab=?', (owner, tab))
            conn.executemany('INSERT INTO asset_demands '
                             '(owner,tab,download_id,kind,tier,position) VALUES (?,?,?,?,?,?)',
                             [(owner, tab, download_id, 'thumbnail', 1, position)
                              for position, download_id in enumerate(ids)])
        self._wake_workers()
        return True

    def clear_owner(self, owner):
        with self.db_lock, self.db() as conn:
            conn.execute('DELETE FROM asset_demand_tabs WHERE owner=?', (str(owner),))
        self._wake_workers()

    def _candidate(self):
        now = self.clock()
        version = self.versions['thumbnail']
        eligible = "a.kind='thumbnail' AND a.version=? AND a.state='queued' AND a.retry_at<=?"
        args = (version, now)
        with self.db_lock, self.db() as conn:
            # Visible thumbnails can use the second slot while preview work
            # owns the first slot. Background thumbnails keep their old pacing.
            visible_only = self.previews.occupies_worker(conn)
            expiry = now - self.DEMAND_SECONDS
            if not visible_only and self._foreground_count >= 8:
                row = conn.execute('SELECT a.* FROM generated_assets a WHERE ' + eligible +
                                   ' AND NOT EXISTS (SELECT 1 FROM asset_demands d JOIN asset_demand_tabs t '
                                   'ON t.owner=d.owner AND t.tab=d.tab WHERE d.download_id=a.download_id '
                                   'AND d.kind=a.kind AND t.touched>?) ORDER BY a.sequence LIMIT 1',
                                   (*args, expiry)).fetchone()
                if row:
                    self._foreground_count = 0
                    return dict(row)
            row = conn.execute('SELECT a.* FROM generated_assets a JOIN asset_demands d '
                               'ON d.download_id=a.download_id AND d.kind=a.kind '
                               'JOIN asset_demand_tabs t ON t.owner=d.owner AND t.tab=d.tab WHERE ' + eligible +
                               ' AND t.touched>? ORDER BY t.changed DESC,d.position,a.sequence LIMIT 1',
                               (*args, expiry)).fetchone()
            if row:
                if not visible_only:
                    self._foreground_count += 1
                return dict(row)
            if visible_only:
                return None
            self._foreground_count = 0
            row = conn.execute('SELECT a.* FROM generated_assets a WHERE ' + eligible +
                               ' ORDER BY a.sequence LIMIT 1', args).fetchone()
            return dict(row) if row else None

    def _queue_wait(self, task):
        # A claim preserves the elapsed wait if the attempt is interrupted.
        queued_at = task['queued_at']
        return task['queue_wait'] + (max(0, self.clock() - queued_at) if queued_at is not None else 0)

    def _claim(self, task):
        with self.publication_scope(task['download_id']):
            if self._shutdown:
                return None
            resolved = self._resolve(task['download_id'])
            if resolved is None:
                self._discard_ineligible_thumbnail(task['download_id'])
                return None
            entry, identity = resolved
            if identity != task['source'] or self.versions.get(task['kind']) != task['version']:
                self._register_thumbnail(entry)
                return None
            output = self.asset_path(entry, task['kind'])
            if task['attempts'] == 0 and self._nonempty(output):
                self._register_thumbnail(entry)
                return None
            token = uuid.uuid4().hex
            temporary = f'{output}.{token}.asset-tmp.jpg'
            self.cache_retirement.discover(entry)
            with self.db_lock, self.db() as conn:
                queue_wait = self._queue_wait(task)
                updated = conn.execute(
                    "UPDATE generated_assets SET state='running',attempts=attempts+1,token=?,temporary_path=?,"
                    "queued_at=NULL,queue_wait=? "
                    "WHERE sequence=? AND state='queued' AND source=? AND attempts<3",
                    (token, temporary, queue_wait, task['sequence'], identity)).rowcount
                if not updated:
                    # A lost sidecar cannot repeatedly reset an exhausted budget.
                    conn.execute("UPDATE generated_assets SET state='failed' WHERE sequence=? AND attempts>=3",
                                 (task['sequence'],))
                    return None
            task.update(token=token, temporary_path=temporary, entry=entry,
                        attempts=task['attempts'] + 1, queue_wait=queue_wait)
            return task

    def _finish(self, task, generated, failure):
        changed = False
        published = False
        log_id = None
        download_id = task['download_id']
        owner = (task['sequence'], task['token'])
        with self.publication_scope(download_id):
            if self._shutdown:
                return
            resolved = self._resolve(download_id)
            with self.db() as conn:
                owned = conn.execute("SELECT 1 FROM generated_assets WHERE sequence=? AND token=? AND state='running'",
                                     owner).fetchone()
            if not owned:
                return
            if resolved is None or resolved[1] != task['source']:
                if resolved is not None:
                    self._remove(self.asset_path(resolved[0], task['kind']))
                with self.db_lock, self.db() as conn:
                    conn.execute('DELETE FROM generated_assets WHERE sequence=? AND token=?', owner)
                return
            entry, _identity = resolved
            output = self.asset_path(entry, task['kind'])
            temporary = task['temporary_path']
            if (generated and self._nonempty(temporary) and self.confined(output)
                    and self.confined(temporary) and not os.path.islink(temporary)):
                try:
                    os.replace(temporary, output)
                except OSError as exc:
                    failure = str(exc)
                else:
                    published = True
            with self.db_lock, self.db() as conn:
                if published:
                    changed = conn.execute(
                        "UPDATE generated_assets SET state='ready',retry_at=0,failure='',"
                        "token=NULL,temporary_path=NULL WHERE sequence=? AND token=?",
                        owner,
                    ).rowcount != 0
                    if changed:
                        log_id = self._queue_generation_log(conn, task)
                else:
                    exhausted = task['attempts'] >= 3
                    delay = 0 if exhausted else self.RETRY_DELAYS[task['attempts'] - 1]
                    failed_at = self.clock()
                    updated = conn.execute(
                        'UPDATE generated_assets SET state=?,retry_at=?,failure=?,queued_at=?,token=NULL,'
                        'temporary_path=NULL WHERE sequence=? AND token=?',
                        ('failed' if exhausted else 'queued', failed_at + delay,
                         (failure or 'Preview extraction failed')[:240],
                         None if exhausted else failed_at, *owner),
                    ).rowcount
                    changed = exhausted and updated
        if changed and published:
            self._record_generation_log(log_id)
            self.cache_retirement.replacement_ready(entry)
        if changed:
            try:
                self.notify([download_id])
            except Exception:
                # Notifications are hints; a disconnected observer cannot stop
                # durable queue progress. A later demand response reconciles it.
                pass

    @staticmethod
    def _sync_file(path):
        with open(path, 'rb') as output:
            os.fsync(output.fileno())

    @staticmethod
    def _sync_directory(path):
        descriptor = os.open(os.path.dirname(path), os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0))
        try:
            try:
                os.fsync(descriptor)
            except OSError as error:
                # Some filesystems do not implement directory synchronization.
                if error.errno not in (errno.EINVAL, errno.ENOTSUP):
                    raise
        finally:
            os.close(descriptor)

    def _finish_montage(self, task, generated, failure):
        if self._shutdown:
            return
        download_id = task['download_id']
        temporary = task['temporary_path']
        output = self.asset_path(task['entry'], 'montage')
        try:
            valid = (generated and self.confined(output) and self.confined(temporary)
                     and not os.path.islink(temporary) and self._valid_preview(temporary))
            if valid:
                self._sync_file(temporary)
                file_identity = self._identity(temporary)
        except OSError:
            valid = False

        identity = uuid.uuid4().hex
        moved = False
        with self.publication_scope(download_id):
            if self._shutdown:
                return
            resolved = self._resolve(download_id)
            reason = self.previews._reason(download_id, resolved, task['source'])
            if not reason and self.asset_path(resolved[0], 'montage') != output:
                reason = 'source_replaced'
            cache, _legacy = self.previews.cached(resolved) if reason or not valid else (None, [])
            with self.db_lock, self.db() as conn:
                if not self.previews.owned(conn, task):
                    return
                if reason or not valid:
                    self.previews.failure(conn, task, resolved, reason or failure or 'extraction_failed',
                                          failed_at=self.clock(), cache=cache)
                    return
                # Negative keys leave the legacy generated_assets sequence keys
                # available for interrupted publications written by older versions.
                conn.execute('INSERT INTO preview_publications '
                             '(sequence,token,download_id,source,version,path,file_identity,identity,job_id,'
                             'queue_wait,computation_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
                             (-task['id'], task['token'], download_id, task['source'],
                              task['version'], output, file_identity, identity, task['id'],
                              task['queue_wait'], task['computation_ms']))
            try:
                os.replace(temporary, output)
                moved = True
            except OSError:
                pass

        # A slow filesystem synchronization may hold the preview worker. The
        # journal protects recovery while other resources remain accessible.
        if moved:
            self._sync_directory(output)
        with self.publication_scope(download_id):
            resolved = self._resolve(download_id)
            reason = self.previews._reason(download_id, resolved, task['source'])
            verified = moved and not reason and self._has_identity(output, file_identity)
            cache, _legacy = self.previews.cached(resolved) if not verified else (None, [])
            with self.db_lock, self.db() as conn:
                if not self.previews.owned(conn, task):
                    return
                if verified:
                    log_id = self._commit_publication(conn, task, resolved[0], output, file_identity, identity)
                else:
                    self.previews.failure(conn, task, resolved, reason or failure or 'extraction_failed',
                                          failed_at=self.clock(), cache=cache)
                    conn.execute('DELETE FROM preview_publications WHERE job_id=?', (task['id'],))
            if moved and not verified:
                self._remove_if_owned(output, file_identity)
        if verified:
            self._record_generation_log(log_id)

    def _commit_publication(self, conn, task, entry, output, file_identity, identity):
        self.maintenance.add_delivery(conn, entry, task['source'], task['version'], output, file_identity, identity)
        conn.execute('UPDATE preview_deliveries SET selected=0,lease_until=MAX(lease_until,?) '
                     'WHERE download_id=? AND version<=? AND identity<>?',
                     (self.clock() + self.maintenance.LEASE_SECONDS, task['download_id'], task['version'], identity))
        self.previews.finish(conn, task, (entry, task['source']), 'ready', '', published=True,
                             cache={'current': task['version'] == self.versions['montage'],
                                    'version': task['version']})
        conn.execute('DELETE FROM preview_publications WHERE job_id=?', (task['id'],))
        return self._queue_generation_log(conn, task)

    def _valid_preview(self, path):
        try:
            return self.validate('montage', path)
        except Exception:
            return False

    def _has_identity(self, path, file_identity):
        try:
            return self.confined(path) and not os.path.islink(path) and self._identity(path) == file_identity
        except OSError:
            return False

    def _remove_if_owned(self, path, file_identity):
        if self._has_identity(path, file_identity):
            self._remove(path)

    def _recover_publications(self):
        while True:
            with self.db() as conn:
                rows = conn.execute('SELECT * FROM preview_publications ORDER BY sequence LIMIT ?',
                                    (self.BATCH_SIZE,)).fetchall()
            if not rows:
                return
            for row in rows:
                with self.publication_scope(row['download_id']):
                    log_id = self._recover_publication(row)
                self._record_generation_log(log_id)

    def _recover_publication(self, row):
        resolved = self._resolve(row['download_id'])
        try:
            valid = (resolved is not None and resolved[1] == row['source']
                     and row['path'] == self.legacy_path(resolved[0], 'montage', row['version'])
                     and self._has_identity(row['path'], row['file_identity'])
                     and self._valid_preview(row['path']))
        except OSError:
            valid = False
        if valid:
            self._sync_file(row['path'])
            self._sync_directory(row['path'])
            resolved = self._resolve(row['download_id'])
            valid = (resolved is not None and resolved[1] == row['source']
                     and row['path'] == self.legacy_path(resolved[0], 'montage', row['version'])
                     and self._has_identity(row['path'], row['file_identity']))
        if not valid:
            self._remove_if_owned(row['path'], row['file_identity'])
        with self.db_lock, self.db() as conn:
            if row['job_id'] is not None:
                task = dict(row, id=row['job_id'], kind='montage')
                if valid and self.previews.owned(conn, task):
                    return self._commit_publication(conn, task, resolved[0], row['path'],
                                                    row['file_identity'], row['identity'])
            elif valid:
                owned = conn.execute(
                    "SELECT 1 FROM generated_assets WHERE sequence=? AND token=? AND state='running'",
                    (row['sequence'], row['token']),
                ).fetchone()
                if owned:
                    self.maintenance.add_delivery(conn, resolved[0], row['source'], row['version'],
                                                  row['path'], row['file_identity'], row['identity'])
                    conn.execute("UPDATE generated_assets SET state='ready',retry_at=0,failure='',"
                                 "token=NULL,temporary_path=NULL WHERE sequence=?", (row['sequence'],))
                    self.previews.set_state(conn, row['download_id'], 'ready', row['version'])
            conn.execute('DELETE FROM preview_publications WHERE sequence=?', (row['sequence'],))

    def _settle_deferred_failure(self, kind):
        pending = self._deferred_failures.get(kind)
        if pending is None:
            return
        task, failure, failed_at = pending
        if kind == 'montage':
            self._recover_publications()
            with self.publication_scope(task['download_id']):
                resolved = self._resolve(task['download_id'])
                reason = self.previews._reason(task['download_id'], resolved, task['source'])
                cache, _legacy = self.previews.cached(resolved)
                with self.db_lock, self.db() as conn:
                    if self.previews.owned(conn, task):
                        self.previews.failure(conn, task, resolved, reason or failure or 'extraction_failed',
                                              failed_at=failed_at, cache=cache)
            self._notify_preview_change([task['download_id']], maintenance=True)
        else:
            exhausted = task['attempts'] >= 3
            delay = 0 if exhausted else self.RETRY_DELAYS[task['attempts'] - 1]
            with self.publication_lock, self.db_lock, self.db() as conn:
                changed = conn.execute(
                    'UPDATE generated_assets SET state=?,retry_at=?,failure=?,queued_at=?,token=NULL,'
                    "temporary_path=NULL WHERE sequence=? AND token=? AND state='running'",
                    ('failed' if exhausted else 'queued', failed_at + delay, failure,
                     None if exhausted else failed_at, task['sequence'], task['token']),
                ).rowcount
            if changed and exhausted:
                self._notify_preview_change([task['download_id']])
        del self._deferred_failures[kind]

    def _notify_preview_change(self, ids, *, maintenance=False):
        if ids:
            try:
                self.notify(ids)
            except Exception:
                pass
        self._maintenance_hint(changed=maintenance)

    def _queue_generation_log(self, conn, task):
        # Persist an admitted event with the publication so recovery can
        # finish a write interrupted between publication and History.
        if task['computation_ms'] is None or self.log_level is None:
            return None
        try:
            if self.log_level(conn) != 'debug':
                return None
            timestamp = datetime.fromtimestamp(self.clock(), timezone.utc).isoformat().replace('+00:00', 'Z')
            return conn.execute(
                'INSERT INTO pending_generation_logs (timestamp,download_id,kind,version,queue_wait_ms,computation_ms) '
                'VALUES (?,?,?,?,?,?)',
                (timestamp, task['download_id'], task['kind'], task['version'],
                 round(task['queue_wait'] * 1000), task['computation_ms']),
            ).lastrowid
        except sqlite3.Error:
            if not conn.in_transaction:
                # The worker must recover a publication if SQLite rolled back its transaction.
                raise
            return None

    def _record_generation_log(self, log_id):
        if log_id is None:
            return
        try:
            # A diagnostics write cannot undo a published asset.
            with self.db_lock, self.db() as conn:
                conn.execute('BEGIN IMMEDIATE')
                row = conn.execute('SELECT * FROM pending_generation_logs WHERE id=?', (log_id,)).fetchone()
                if row is None:
                    return
                if row['kind'] == 'montage':
                    event, component, message = 'preview_generated', 'Preview cache', 'Preview sequence generated'
                else:
                    event, component, message = 'thumbnail_generated', 'Thumbnail cache', 'Thumbnail generated'
                data = {key: row[key] for key in ('download_id', 'queue_wait_ms', 'computation_ms')}
                self.maintenance.log_event(conn, 'debug', event, component, 'ready', message, data,
                                           target=row['version'], timestamp=row['timestamp'], admitted=True)
                conn.execute('DELETE FROM pending_generation_logs WHERE id=?', (log_id,))
        except Exception:
            try:
                # Drop a failed write so a diagnostics fault cannot back up generation.
                with self.db_lock, self.db() as conn:
                    conn.execute('DELETE FROM pending_generation_logs WHERE id=?', (log_id,))
            except sqlite3.Error:
                pass
        else:
            self._maintenance_hint(changed=True)

    def _recover_generation_logs(self):
        last_id = 0
        while True:
            try:
                with self.db() as conn:
                    rows = conn.execute('SELECT id FROM pending_generation_logs WHERE id>? ORDER BY id LIMIT ?',
                                        (last_id, self.BATCH_SIZE)).fetchall()
            except sqlite3.Error:
                return
            if not rows:
                return
            for row in rows:
                last_id = row['id']
                self._record_generation_log(last_id)

    def step(self):
        """Run one eligible preview or thumbnail task for deterministic callers."""
        if self._step_preview() or self._step_thumbnail():
            return True
        self.maintenance.cleanup()
        return False

    def _step_preview(self):
        if self._shutdown or not self._generation_lock.acquire(blocking=False):
            return False
        try:
            self._settle_deferred_failure('montage')
            task, worked, notifications = self.previews.next()
            if task is not None:
                self._maintenance_hint(changed=True)
                try:
                    self._execute(task)
                except BaseException:
                    # Preserve the claim so recovery can settle the job even
                    # after an exception outside the normal retry path.
                    self._deferred_failures.setdefault(
                        'montage', (task, 'extraction_failed', self.clock()),
                    )
                    raise
                self._thumbnail_wake.set()
            else:
                self._notify_preview_change(notifications, maintenance=bool(notifications))
            return worked
        finally:
            self._generation_lock.release()

    def _step_thumbnail(self):
        if self._shutdown or not self._thumbnail_generation_lock.acquire(blocking=False):
            return False
        try:
            remaining = self._register_requested_thumbnails()
            self._settle_deferred_failure('thumbnail')
            task = self._candidate()
            if task is None:
                return remaining
            task = self._claim(task)
            if task is not None:
                self._execute(task)
            return True
        finally:
            self._thumbnail_generation_lock.release()

    def _execute(self, task):
        kind = task['kind']
        generated, failure = False, ''
        started = self.monotonic()
        try:
            generated = bool(self.generate(kind, task['entry']['filename'], task['temporary_path']))
        except PreviewUnavailable:
            failure = 'zero_excerpts'
        except Exception:
            # Decoder errors are recorded against the job's bounded budget.
            failure = 'extraction_failed'
        task['computation_ms'] = round((self.monotonic() - started) * 1000) if generated else None
        try:
            try:
                if kind == 'montage':
                    self._finish_montage(task, generated, failure)
                    self._notify_preview_change([task['download_id']], maintenance=True)
                else:
                    self._finish(task, generated, failure)
                    current = self._resolve(task['download_id'])
                    if current and current[1] != task['source']:
                        self._register_thumbnail(current[0])
            except (OSError, sqlite3.Error) as exc:
                self._deferred_failures[kind] = (
                    task, failure or f'{type(exc).__name__}: {exc}'[:240], self.clock(),
                )
        finally:
            self._remove(task['temporary_path'])
            for path in glob.glob(task['temporary_path'] + '.*.tmp.*'):
                self._remove(path)

    def reconcile_batch(self):
        """Find missing static thumbnails without discovering preview work."""
        if self._scan_done:
            return False
        deadline = time.monotonic() + self.RECONCILE_SECONDS
        with self.db() as conn:
            rows = conn.execute("SELECT rowid AS asset_rowid,id FROM downloads WHERE rowid>? "
                                "AND status='finished' ORDER BY rowid LIMIT ?",
                                (self._scan_cursor, self.BATCH_SIZE)).fetchall()
        if not rows:
            self._scan_done = True
            return False
        for row in rows:
            if self._stop.is_set():
                return False
            entry = self.get_entry(row['id'])
            if entry is not None:
                self._register_thumbnail(entry)
            self._scan_cursor = row['asset_rowid']
            if time.monotonic() >= deadline:
                break
        return True

    def _remove_abandoned_temporary(self, row, kind):
        entry = self.get_entry(row['download_id'])
        token = row['token']
        path = row['temporary_path']
        if not entry or not path or not token or len(token) != 32 or any(c not in '0123456789abcdef' for c in token):
            return
        output = (self.legacy_path(entry, kind, row['version']) if kind == 'montage'
                  else self.asset_path(entry, kind))
        suffix = '.mp4' if kind == 'montage' else '.jpg'
        if (output and path == f'{output}.{token}.asset-tmp{suffix}' and self.confined(output)
                and self.confined(path) and not os.path.islink(path)):
            self._remove(path)
            for temporary in glob.glob(path + '.*.tmp.*'):
                self._remove(temporary)

    def _recover(self):
        self._recover_publications()
        self._recover_generation_logs()
        with self.db() as conn:
            interrupted = conn.execute("SELECT * FROM preview_jobs WHERE state='generating'").fetchall()
            abandoned = conn.execute("SELECT * FROM generated_assets WHERE state='running'").fetchall()
        for row in interrupted:
            with self.publication_scope(row['download_id']):
                self._remove_abandoned_temporary(row, 'montage')
        for row in abandoned:
            with self.publication_scope(row['download_id']):
                self._remove_abandoned_temporary(row, row['kind'])
        self.previews.recover()
        with self.db_lock, self.db() as conn:
            conn.executemany("UPDATE generated_assets SET state=CASE WHEN attempts>=3 THEN 'failed' ELSE 'queued' END,"
                             'queued_at=?,token=NULL,temporary_path=NULL WHERE sequence=?',
                             [(self.clock(), row['sequence']) for row in abandoned if row['kind'] == 'thumbnail'])
            conn.executemany('DELETE FROM generated_assets WHERE sequence=?',
                             [(row['sequence'],) for row in abandoned if row['kind'] == 'montage'])
            conn.execute("UPDATE generated_assets SET queued_at=? WHERE kind='thumbnail' AND state='queued' "
                         "AND queued_at IS NULL", (self.clock(),))
        self.cache_retirement.cleanup()
        self._maintenance_hint()

    def _run(self):
        failures = 0
        self._preview_running.set()
        try:
            self._maintenance_hint(changed=True)
            while not self._stop.is_set():
                self._wake.clear()
                try:
                    if not self._recovered.is_set():
                        self._recover()
                        self._recovered.set()
                        self._thumbnail_wake.set()
                    worked = self._step_preview()
                    delay = 0 if worked else self.previews.retry_wait()
                except (OSError, sqlite3.Error):
                    delay = 1
                except Exception:
                    failures += 1
                    if failures >= self.MAX_PREVIEW_WORKER_FAILURES:
                        logger.exception('Preview processing stopped after repeated worker failures')
                        return
                    logger.exception('Preview worker iteration failed')
                    self._stop.wait(1)
                    continue
                else:
                    failures = 0
                self._wake.wait(delay)
        finally:
            self._preview_running.clear()
            self._maintenance_hint(changed=True)

    def _run_visible_thumbnails(self):
        while not self._stop.is_set():
            self._thumbnail_wake.clear()
            scanning = worked = False
            if self._recovered.is_set():
                try:
                    scanning = self.reconcile_batch()
                    worked = self._step_thumbnail()
                    if not worked:
                        self.maintenance.cleanup()
                except (OSError, sqlite3.Error):
                    pass
            if not worked and not scanning:
                self._thumbnail_wake.wait(1)

    def start(self):
        """Start independent preview and thumbnail workers."""
        with self._service_lock:
            preview_alive = self._thread is not None and self._thread.is_alive()
            thumbnail_alive = self._thumbnail_thread is not None and self._thumbnail_thread.is_alive()
            if preview_alive or (self._stop.is_set() and thumbnail_alive):
                return self._thread
            if not thumbnail_alive:
                self._deferred_failures.clear()
                self._shutdown = False
                self._stop.clear()
                self._recovered.clear()
                self._scan_cursor, self._scan_done = 0, False
            self._thread = threading.Thread(target=self._run, name='vdl-assets', daemon=True)
            self._thread.start()
            if not thumbnail_alive:
                self._thumbnail_thread = threading.Thread(target=self._run_visible_thumbnails,
                                                           name='vdl-visible-thumbnails', daemon=True)
                self._thumbnail_thread.start()
            return self._thread

    def stop(self):
        with self._service_lock:
            self._shutdown = True
            self._stop.set()
            self._wake_workers()
            threads = (self._thread, self._thumbnail_thread)
        deadline = time.monotonic() + 5
        for thread in threads:
            if thread is not None and thread is not threading.current_thread():
                thread.join(timeout=max(0, deadline - time.monotonic()))
        return threads[0]
