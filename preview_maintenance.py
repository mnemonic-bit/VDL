"""Durable preview provenance, publication journal, and outcome log."""
import json
import hashlib
import os
from datetime import datetime, timezone


LOG_PRIORITIES = {'debug': 0, 'info': 1, 'warning': 2, 'error': 3}
DEFAULT_LOG_LEVEL = 'info'


class PreviewMaintenance:
    COOLDOWN = 30
    LEASE_SECONDS = 120

    @staticmethod
    def init_schema(conn):
        conn.executescript("""
            CREATE TABLE IF NOT EXISTS preview_deliveries (
                identity TEXT PRIMARY KEY, download_id TEXT NOT NULL, source TEXT NOT NULL,
                version INTEGER NOT NULL, path TEXT NOT NULL, file_identity TEXT NOT NULL,
                selected INTEGER NOT NULL DEFAULT 1, lease_until REAL NOT NULL DEFAULT 0,
                cleanup_failed INTEGER NOT NULL DEFAULT 0, cleanup_retry_at REAL NOT NULL DEFAULT 0,
                retiring INTEGER NOT NULL DEFAULT 0,
                UNIQUE(download_id,source,version,path)
            );
            CREATE INDEX IF NOT EXISTS preview_delivery_selection
                ON preview_deliveries(download_id,source,selected,version);
            CREATE INDEX IF NOT EXISTS preview_delivery_cleanup
                ON preview_deliveries(selected,lease_until,identity);
            CREATE TABLE IF NOT EXISTS preview_publications (
                sequence INTEGER PRIMARY KEY, token TEXT NOT NULL, download_id TEXT NOT NULL,
                source TEXT NOT NULL, version INTEGER NOT NULL, path TEXT NOT NULL,
                file_identity TEXT NOT NULL, identity TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS system_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL,
                severity TEXT NOT NULL, event_type TEXT NOT NULL, component TEXT NOT NULL,
                campaign_id INTEGER, target INTEGER, lifecycle_state TEXT NOT NULL,
                message TEXT NOT NULL, data TEXT NOT NULL, counters TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS system_log_expiry ON system_logs(rtrim(timestamp, 'Z'));
        """)
        delivery_columns = {row[1] for row in conn.execute('PRAGMA table_info(preview_deliveries)')}
        if 'cleanup_retry_at' not in delivery_columns:
            conn.execute('ALTER TABLE preview_deliveries ADD COLUMN cleanup_retry_at REAL NOT NULL DEFAULT 0')
        if 'retiring' not in delivery_columns:
            conn.execute('ALTER TABLE preview_deliveries ADD COLUMN retiring INTEGER NOT NULL DEFAULT 0')
        conn.execute('CREATE INDEX IF NOT EXISTS preview_cleanup_retry ON preview_deliveries(selected,cleanup_retry_at,lease_until)')
        if 'job_id' not in {row[1] for row in conn.execute('PRAGMA table_info(preview_publications)')}:
            conn.execute('ALTER TABLE preview_publications ADD COLUMN job_id INTEGER')
        conn.execute('CREATE INDEX IF NOT EXISTS preview_publications_download ON preview_publications(download_id)')



    def __init__(self, queue):
        self.q = queue

    def log_event(self, conn, severity, event_type, component, state, message, data, *,
                  target=None, timestamp=None, admitted=False):
        if not admitted:
            level = self.q.log_level(conn) if self.q.log_level else DEFAULT_LOG_LEVEL
            if LOG_PRIORITIES[severity] < LOG_PRIORITIES[level]:
                return False
        if timestamp is None:
            timestamp = datetime.fromtimestamp(self.q.clock(), timezone.utc).isoformat().replace('+00:00', 'Z')
        conn.execute('INSERT INTO system_logs(timestamp,severity,event_type,component,campaign_id,'
                     'target,lifecycle_state,message,data,counters) VALUES (?,?,?,?,?,?,?,?,?,?)',
                     (timestamp, severity, event_type, component, None, target, state, message,
                      json.dumps(data), '{}'))
        return True

    def log_outcome(self, conn, task, state, reason):
        explanation = {
            'source_missing': 'source file is missing',
            'source_ineligible': 'source is no longer eligible',
            'source_replaced': 'source changed before publication',
            'zero_excerpts': 'there were zero usable excerpts',
            'retries_exhausted': 'generation retries were exhausted',
        }.get(reason, reason)
        version = task['version']
        if state == 'ready':
            event, severity = 'preview_published', 'info'
            message = f'Published preview sequence (recipe {version}).'
        else:
            event = f'preview_{state}'
            severity = 'error' if state == 'failed' else 'warning'
            message = f'Preview sequence {state} for recipe {version} because {explanation}.'
        self.log_event(conn, severity, event, 'Preview cache', state, message,
                       {'download_id': task['download_id'], 'reason': reason}, target=version)

    def add_delivery(self, conn, entry, source, version, path, file_identity=None, identity=None):
        if file_identity is None:
            if not self.q.confined(path) or not self.q._nonempty(path):
                return None
            file_identity = self.q._identity(path)
        row = conn.execute('SELECT * FROM preview_deliveries WHERE download_id=? AND source=? AND version=? AND path=?',
                            (entry['id'], source, version, path)).fetchone()
        if row and row['file_identity'] == file_identity:
            return row['identity']
        if row:
            conn.execute('DELETE FROM preview_deliveries WHERE identity=?', (row['identity'],))
        identity = identity or self.asset_identity(entry['id'], source, version, path, file_identity)
        conn.execute('INSERT INTO preview_deliveries(identity,download_id,source,version,path,file_identity) VALUES (?,?,?,?,?,?)',
                     (identity, entry['id'], source, version, path, file_identity))
        return identity

    @staticmethod
    def asset_identity(download_id, source, version, path, file_identity):
        return hashlib.sha256(json.dumps([download_id, source, version, path, file_identity]).encode()).hexdigest()[:32]

    def _verified_deliveries(self, source, deliveries):
        current = self.q.versions['montage']
        for row in deliveries:
            if row['retiring'] or row['source'] != source or row['version'] > current:
                continue
            try:
                if (self.q.confined(row['path']) and self.q._nonempty(row['path'])
                        and self.q._identity(row['path']) == row['file_identity']):
                    yield dict(row)
            except OSError:
                continue

    def _legacy_deliveries(self, entry, source, records, deliveries):
        for row in records:
            version = row['version']
            if (row['kind'] != 'montage' or row['source'] != source or row['state'] != 'ready'
                    or version > self.q.versions['montage']):
                continue
            path = self.q.legacy_path(entry, 'montage', version)
            if not path or any(item['source'] == source and item['version'] == version
                               for item in deliveries):
                continue
            try:
                if not self.q.confined(path) or os.path.islink(path) or not self.q._nonempty(path):
                    continue
                file_identity = self.q._identity(path)
            except OSError:
                continue
            identity = self.asset_identity(entry['id'], source, version, path, file_identity)
            yield dict(version=version, path=path, source=source, file_identity=file_identity,
                       selected=1, lease_until=0, identity=identity)

    def _select(self, rows, identity=None):
        current = self.q.versions['montage']
        has_current = any(row['selected'] and row['version'] == current for row in rows)
        for row in sorted(rows, key=lambda item: item['version'], reverse=True):
            if identity is not None:
                if row['identity'] != identity:
                    continue
                if not row['selected'] and has_current and row['lease_until'] <= self.q.clock():
                    continue
            elif has_current and not row['selected']:
                continue
            return dict(available=True, current=row['version'] == current, version=row['version'],
                        identity=row['identity'], path=row['path'], source=row['source'],
                        file_identity=row['file_identity'])
        return {'available': False, 'current': False, 'identity': None}

    def delivery_metadata(self, entry, source, records, deliveries):
        """Read delivery metadata without admitting work or mutating a lease."""
        usable = list(self._verified_deliveries(source, deliveries))
        usable.extend(self._legacy_deliveries(entry, source, records, deliveries))
        return self._select(usable)

    def _read_deliveries(self, conn, entry, source):
        download_id = entry['id']
        rows = conn.execute('SELECT * FROM preview_deliveries WHERE download_id=? AND source=?',
                            (download_id, source)).fetchall()
        records = conn.execute("SELECT * FROM generated_assets WHERE download_id=? AND kind='montage' "
                               "AND state='ready' AND source=?", (download_id, source)).fetchall()
        return list(self._verified_deliveries(source, rows)), list(self._legacy_deliveries(entry, source, records, rows))

    def _adopt_legacy(self, conn, entry, source, legacy):
        for row in legacy:
            if not conn.execute("SELECT 1 FROM generated_assets WHERE download_id=? AND kind='montage' "
                                "AND version=? AND source=? AND state='ready'",
                                (entry['id'], row['version'], source)).fetchone():
                continue
            self.add_delivery(conn, entry, source, row['version'], row['path'], row['file_identity'], row['identity'])
            # A later file at the same path cannot reuse migrated provenance.
            conn.execute("DELETE FROM generated_assets WHERE download_id=? AND kind='montage' "
                         "AND version=? AND source=? AND state='ready'",
                         (entry['id'], row['version'], source))

    def delivery(self, entry, identity=None, lease=False, *, authorize=None):
        empty = {'available': False, 'current': False, 'identity': None}
        resolved = self.q._resolve(entry['id'])
        if resolved is None:
            return empty
        entry, source = resolved
        with self.q.db() as conn:
            conn.execute('BEGIN')
            if authorize is not None:
                authorize(conn)
            if conn.execute('SELECT 1 FROM asset_invalidations WHERE download_id=?', (entry['id'],)).fetchone():
                return empty
            usable, legacy = self._read_deliveries(conn, entry, source)
            expected_current = conn.execute(
                'SELECT identity FROM preview_deliveries WHERE download_id=? AND source=? AND version=? '
                'AND selected=1',
                (entry['id'], source, self.q.versions['montage']),
            ).fetchone()
        selected = self._select(usable + legacy, identity)
        if selected['available'] and (lease or legacy):
            with self.q.db_lock, self.q.db() as conn:
                if authorize is not None:
                    authorize(conn)
                if conn.execute('SELECT 1 FROM asset_invalidations WHERE download_id=?', (entry['id'],)).fetchone():
                    return empty
                self._adopt_legacy(conn, entry, source, legacy)
                if legacy:
                    cache = self._select(usable + legacy)
                    self.q.previews.record_availability(conn, entry, source, cache if cache['available'] else None)
                if lease:
                    now = self.q.clock()
                    # Permit fallback after the current file went missing. A
                    # newly published current delivery fences expired leases.
                    missing_current = ''
                    if (expected_current and not any(
                            row['identity'] == expected_current['identity'] for row in usable)):
                        missing_current = expected_current['identity']
                    updated = conn.execute(
                        'UPDATE preview_deliveries SET lease_until=MAX(lease_until,?) '
                        'WHERE identity=? AND file_identity=? AND retiring=0 '
                        'AND (selected=1 OR lease_until>? OR NOT EXISTS ('
                        'SELECT 1 FROM preview_deliveries WHERE download_id=? AND source=? AND version=? '
                        'AND selected=1 AND identity<>?))',
                        (now + self.LEASE_SECONDS, selected['identity'], selected['file_identity'], now,
                         entry['id'], source, self.q.versions['montage'], missing_current),
                    ).rowcount
                    if not updated:
                        return empty
        return selected

    def cleanup(self):
        self.q.cache_retirement.cleanup()
        with self.q.db() as conn:
            rows = conn.execute('SELECT * FROM preview_deliveries WHERE selected=0 AND lease_until<=? '
                                'AND cleanup_retry_at<=? ORDER BY cleanup_retry_at,identity LIMIT ?', (self.q.clock(), self.q.clock(), self.q.BATCH_SIZE)).fetchall()
        for row in rows:
            with self.q.publication_scope(row['download_id']):
                entry = self.q.get_entry(row['download_id'])
                replacement = self.delivery(entry) if entry else {'available': False}
                if not replacement['available'] or not replacement['current']:
                    self._defer_cleanup(row)
                    continue
                expected = self.q.legacy_path(entry, 'montage', row['version']) if entry else None
                if (row['path'] == replacement['path'] or not self.q.confined(row['path'])
                        or row['path'] != expected
                        or os.path.realpath(row['path']) == os.path.realpath(entry['filename'])):
                    self._defer_cleanup(row)
                    continue
                with self.q.db_lock, self.q.db() as conn:
                    # Fence lease renewal before unlinking, including after
                    # a restart between removing the file and deleting the row.
                    claimed = conn.execute('UPDATE preview_deliveries SET retiring=1 '
                                           'WHERE identity=? AND selected=0 AND lease_until<=?',
                                           (row['identity'], self.q.clock())).rowcount
                if not claimed:
                    continue
                try:
                    # A reused filename is no longer the artifact we own.
                    if os.path.exists(row['path']) and self.q._identity(row['path']) != row['file_identity']:
                        self._defer_cleanup(row)
                        continue
                    os.remove(row['path'])
                except FileNotFoundError:
                    pass
                except OSError:
                    self._defer_cleanup(row)
                    if not row['cleanup_failed']:
                        with self.q.db_lock, self.q.db() as conn:
                            conn.execute('UPDATE preview_deliveries SET cleanup_failed=1 WHERE identity=?', (row['identity'],))
                    continue
                with self.q.db_lock, self.q.db() as conn:
                    conn.execute('DELETE FROM preview_deliveries WHERE identity=?', (row['identity'],))

    def _defer_cleanup(self, row):
        with self.q.db_lock, self.q.db() as conn:
            conn.execute('UPDATE preview_deliveries SET retiring=0,cleanup_retry_at=? WHERE identity=?',
                         (self.q.clock() + self.COOLDOWN, row['identity']))

    def logs(self, *, page=1, page_size=50, text='', severity='', snapshot_id=None):
        page_size = max(1, min(int(page_size), 100))
        page = max(1, int(page))
        with self.q.db() as conn:
            conn.execute('BEGIN')
            snapshot_id = int(snapshot_id) if snapshot_id is not None else conn.execute('SELECT COALESCE(MAX(id),0) FROM system_logs').fetchone()[0]
            where, args = 'id<=?', [snapshot_id]
            if text:
                where += ' AND instr(lower(message),lower(?))>0'
                args.append(text[:500])
            if severity:
                where += ' AND severity=?'
                args.append(severity)
            total = conn.execute('SELECT COUNT(*) FROM system_logs WHERE ' + where, args).fetchone()[0]
            pages = max(1, (total + page_size - 1) // page_size)
            page = min(page, pages)
            rows = conn.execute('SELECT * FROM system_logs WHERE ' + where
                                + " ORDER BY rtrim(timestamp, 'Z') DESC,id DESC LIMIT ? OFFSET ?",
                                (*args, page_size, (page - 1) * page_size)).fetchall()
            items = []
            for row in rows:
                item = dict(row)
                item['data'] = json.loads(item['data'])
                item['counters'] = json.loads(item['counters'])
                items.append(item)
        return dict(items=items, page=page, page_size=page_size, total=total, pages=pages, snapshot_id=snapshot_id)

