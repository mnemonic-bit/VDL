"""Accepted preview work and its durable dispatch order."""
import os
import uuid


class PreviewUnavailable(Exception):
    """The preview recipe found no usable excerpts in an eligible source."""


class PreviewJobs:
    def __init__(self, queue):
        self.q = queue

    @staticmethod
    def init_schema(conn):
        columns = {row[1] for row in conn.execute('PRAGMA table_info(downloads)')}
        if 'preview_state' not in columns:
            conn.execute("ALTER TABLE downloads ADD COLUMN preview_state TEXT NOT NULL DEFAULT 'pending'")
        if 'preview_version' not in columns:
            conn.execute('ALTER TABLE downloads ADD COLUMN preview_version INTEGER')
        conn.executescript("""
            CREATE TABLE IF NOT EXISTS preview_jobs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                download_id TEXT NOT NULL REFERENCES downloads(id) ON DELETE CASCADE,
                source TEXT NOT NULL,
                version INTEGER NOT NULL,
                state TEXT NOT NULL CHECK(state IN ('queued','generating','ready','unavailable','failed')),
                attempts INTEGER NOT NULL DEFAULT 0,
                retry_at REAL NOT NULL DEFAULT 0,
                reason TEXT NOT NULL DEFAULT '',
                token TEXT,
                temporary_path TEXT,
                generation INTEGER NOT NULL DEFAULT 1,
                UNIQUE(download_id,source,version)
            );
            CREATE INDEX IF NOT EXISTS preview_jobs_state ON preview_jobs(state,retry_at);
            CREATE TABLE IF NOT EXISTS preview_queue (
                entry_id INTEGER PRIMARY KEY AUTOINCREMENT,
                job_id INTEGER NOT NULL REFERENCES preview_jobs(id) ON DELETE CASCADE,
                generation INTEGER NOT NULL,
                priority INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS preview_queue_dispatch
                ON preview_queue(priority, CASE WHEN priority=1 THEN -entry_id ELSE entry_id END);
            CREATE INDEX IF NOT EXISTS preview_queue_job ON preview_queue(job_id);
        """)

    @property
    def version(self):
        return self.q.versions['montage']

    def _job(self, conn, download_id, source):
        return conn.execute(
            'SELECT * FROM preview_jobs WHERE download_id=? AND source=? AND version=?',
            (download_id, source, self.version),
        ).fetchone()

    @staticmethod
    def set_state(conn, download_id, state, version):
        current = conn.execute('SELECT preview_state,preview_version FROM downloads WHERE id=?',
                               (download_id,)).fetchone()
        if current is not None and (current['preview_state'], current['preview_version']) != (state, version):
            conn.execute('UPDATE downloads SET preview_state=?,preview_version=? WHERE id=?',
                         (state, version, download_id))

    @staticmethod
    def state(job, cache):
        if cache and (cache['current'] or job is None or job['state'] == 'ready'):
            return 'ready'
        if job is None or job['state'] == 'ready':
            return 'pending'
        return job['state']

    def record_availability(self, conn, entry, source, cache):
        job = self._job(conn, entry['id'], source)
        state = self.state(job, cache)
        self.set_state(conn, entry['id'], state, cache['version'] if cache else None)

    @staticmethod
    def _append(conn, job, priority):
        conn.execute('INSERT INTO preview_queue(job_id,generation,priority) VALUES (?,?,?)',
                     (job['id'], job['generation'], priority))

    def cached(self, resolved):
        if resolved is None:
            return None, []
        entry, source = resolved
        with self.q.db() as conn:
            usable, legacy = self.q.maintenance._read_deliveries(conn, entry, source)
        selected = self.q.maintenance._select(usable + legacy)
        return selected if selected['available'] else None, legacy

    def request(self, entry, *, direct, authorize):
        download_id = entry['id']
        accepted = False
        if authorize is None:
            resolved = self.q._resolve(download_id)
        else:
            with self.q.db() as conn:
                entry = authorize(conn)
            resolved = self.q._source(entry)
        cache, legacy = self.cached(resolved)
        with self.q.db_lock, self.q.db() as conn:
            if authorize is not None:
                current = authorize(conn)
                if current['filename'] != entry['filename'] or current['status'] != entry['status']:
                    return 'pending'
            if conn.execute('SELECT 1 FROM asset_invalidations WHERE download_id=?',
                            (download_id,)).fetchone():
                return 'unavailable'
            if resolved is None:
                # Keep an accepted job visible until dispatch records its outcome.
                job = conn.execute("SELECT state FROM preview_jobs WHERE download_id=? "
                                   "AND state IN ('queued','generating') LIMIT 1",
                                   (download_id,)).fetchone()
                state = job['state'] if job else 'unavailable'
                self.set_state(conn, download_id, state, None)
                return state
            entry, source = resolved
            self.q.maintenance._adopt_legacy(conn, entry, source, legacy)
            job = self._job(conn, download_id, source)
            if cache and cache['current']:
                state = 'ready'
            else:
                priority = 1 if direct else (3 if cache else 2)
                if job is None:
                    conn.execute("INSERT INTO preview_jobs (download_id,source,version,state,queued_at) "
                                 "VALUES (?,?,?,'queued',?)", (download_id, source, self.version, self.q.clock()))
                    job = self._job(conn, download_id, source)
                    self._append(conn, job, priority)
                    accepted = True
                elif (job['state'] == 'ready'
                      or (job['state'] == 'unavailable' and job['reason'] != 'zero_excerpts')):
                    conn.execute("UPDATE preview_jobs SET state='queued', attempts=0, retry_at=0, "
                                 "reason='', generation=generation+1, queue_wait=0, queued_at=? WHERE id=?",
                                 (self.q.clock(), job['id']))
                    job = self._job(conn, download_id, source)
                    self._append(conn, job, priority)
                    accepted = True
                elif direct and job['state'] in ('queued', 'generating'):
                    self._append(conn, job, priority)
                    accepted = True
                state = self.state(job, cache)
            self.set_state(conn, download_id, state, cache['version'] if cache else None)
        if accepted:
            self.q._wake_workers()
            self.q._maintenance_hint(changed=True)
        return state

    def _reason(self, download_id, resolved, source):
        if resolved is not None:
            return 'source_replaced' if resolved[1] != source else ''
        entry = self.q.get_entry(download_id)
        if entry and not os.path.isfile(entry.get('filename') or ''):
            return 'source_missing'
        return 'source_ineligible'

    def next(self):
        """Select work in priority order, then atomically claim the surviving job."""
        if self.q._shutdown:
            return None, False, []
        with self.q.db_lock, self.q.db() as conn:
            tasks = conn.execute(
                "SELECT j.*, q.entry_id, q.generation AS queued_generation FROM preview_queue q "
                "JOIN preview_jobs j ON j.id=q.job_id "
                "WHERE j.generation<>q.generation OR j.state<>'queued' OR j.retry_at<=? "
                "ORDER BY q.priority, CASE WHEN q.priority=1 THEN -q.entry_id ELSE q.entry_id END LIMIT ?",
                (self.q.clock(), self.q.BATCH_SIZE),
            ).fetchall()
            for row in tasks:
                if row['state'] == 'queued' and row['generation'] == row['queued_generation']:
                    break
                conn.execute('DELETE FROM preview_queue WHERE entry_id=?', (row['entry_id'],))
            else:
                return None, len(tasks) == self.q.BATCH_SIZE, []
            task = dict(row, kind='montage')
        download_id = task['download_id']
        with self.q.publication_scope(download_id):
            resolved = self.q._resolve(download_id)
            reason = self._reason(download_id, resolved, task['source'])
            cache, legacy = self.cached(resolved)
            with self.q.db_lock, self.q.db() as conn:
                active = conn.execute("SELECT 1 FROM preview_jobs WHERE id=? AND generation=? AND state='queued'",
                                      (task['id'], task['generation'])).fetchone()
                if not active or self.q._shutdown:
                    return None, True, []
                if resolved:
                    entry, source = resolved
                    self.q.maintenance._adopt_legacy(conn, entry, source, legacy)
                if reason:
                    self.finish(conn, task, resolved, 'unavailable', reason, cache=cache)
                    return None, True, [download_id]
                if cache and cache['current']:
                    self.finish(conn, task, resolved, 'ready', '', cache=cache)
                    return None, True, [download_id]
                if task['attempts'] >= 3:
                    self.finish(conn, task, resolved, 'failed', 'retries_exhausted', cache=cache)
                    return None, True, [download_id]
                output = self.q.asset_path(entry, 'montage')
                token = uuid.uuid4().hex
                temporary = f'{output}.{token}.asset-tmp.mp4'
                queue_wait = self.q._queue_wait(task)
                conn.execute("UPDATE preview_jobs SET state='generating',attempts=attempts+1,"
                             "token=?,temporary_path=?,queued_at=NULL,queue_wait=? WHERE id=?",
                             (token, temporary, queue_wait, task['id']))
                self.set_state(conn, download_id, 'generating', cache['version'] if cache else None)
                task.update(token=token, temporary_path=temporary, entry=entry,
                            attempts=task['attempts'] + 1, queue_wait=queue_wait)
        return task, True, []

    def finish(self, conn, task, resolved, state, reason, *, cache, published=False,
               retry_at=0, queued_at=None):
        """Update ownership, the video summary, and the outcome log together."""
        conn.execute('UPDATE preview_jobs SET state=?,retry_at=?,reason=?,queued_at=?,token=NULL,'
                     'temporary_path=NULL WHERE id=?',
                     (state, retry_at, reason, queued_at, task['id']))
        if resolved is None:
            self.set_state(conn, task['download_id'], 'unavailable', None)
        else:
            _entry, source = resolved
            active = self._job(conn, task['download_id'], source)
            self.set_state(conn, task['download_id'], self.state(active, cache),
                           cache['version'] if cache else None)
        if state != 'queued' and 'entry_id' in task:
            conn.execute('DELETE FROM preview_queue WHERE entry_id=?', (task['entry_id'],))
        if published or state in ('failed', 'unavailable'):
            self.q.maintenance.log_outcome(conn, task, state, reason)

    def failure(self, conn, task, resolved, reason, *, failed_at, cache):
        if reason == 'zero_excerpts' or reason.startswith('source_'):
            self.finish(conn, task, resolved, 'unavailable', reason, cache=cache)
        elif task['attempts'] >= 3:
            self.finish(conn, task, resolved, 'failed', 'retries_exhausted', cache=cache)
        else:
            retry_at = failed_at + self.q.RETRY_DELAYS[task['attempts'] - 1]
            self.finish(conn, task, resolved, 'queued', reason, retry_at=retry_at,
                        queued_at=failed_at, cache=cache)

    def owned(self, conn, task):
        return conn.execute("SELECT 1 FROM preview_jobs WHERE id=? AND token=? AND state='generating'",
                            (task['id'], task['token'])).fetchone()

    def recover_legacy_demand(self, conn):
        # A persisted intentional hover is the only previous admission record
        # that identifies requested montage work independently of backfill.
        rows = conn.execute("""
            SELECT a.*, MAX(t.changed) AS latest
              FROM asset_demands d
              JOIN asset_demand_tabs t ON t.owner=d.owner AND t.tab=d.tab
              JOIN generated_assets a ON a.download_id=d.download_id AND a.kind='montage'
             WHERE d.kind='montage' AND d.tier=2 AND a.state IN ('queued','running')
             GROUP BY a.sequence ORDER BY latest, a.sequence DESC
        """).fetchall()
        for row in rows:
            inserted = conn.execute(
                "INSERT OR IGNORE INTO preview_jobs(download_id,source,version,state,attempts,retry_at,"
                "queued_at,queue_wait) VALUES (?,?,?,'queued',?,?,?,?)",
                (row['download_id'], row['source'], row['version'], row['attempts'], row['retry_at'],
                 row['queued_at'], row['queue_wait']),
            )
            if inserted.rowcount:
                self._append(conn, {'id': inserted.lastrowid, 'generation': 1}, 1)
                conn.execute("UPDATE downloads SET preview_state='queued' WHERE id=?", (row['download_id'],))

    def recover(self):
        with self.q.db_lock, self.q.db() as conn:
            self.recover_legacy_demand(conn)
            # The old tab records also contained visibility hints. New workers
            # only persist accepted jobs when a request actually needs work.
            conn.execute('DELETE FROM asset_demand_tabs')
            rows = conn.execute("SELECT * FROM preview_jobs WHERE state IN ('queued','generating') "
                                "AND version<>? ORDER BY id", (self.version,)).fetchall()
            for row in rows:
                current = self._job(conn, row['download_id'], row['source'])
                if current is None:
                    conn.execute("UPDATE preview_jobs SET version=?,state='queued',attempts=0,retry_at=0,"
                                 "reason='',token=NULL,temporary_path=NULL WHERE id=?",
                                 (self.version, row['id']))
                else:
                    if current['state'] in ('queued', 'generating'):
                        conn.execute('UPDATE preview_queue SET job_id=?,generation=? '
                                     'WHERE job_id=? AND generation=?',
                                     (current['id'], current['generation'], row['id'], row['generation']))
                    conn.execute('DELETE FROM preview_jobs WHERE id=?', (row['id'],))
            conn.execute("UPDATE preview_jobs SET state='queued',token=NULL,temporary_path=NULL "
                         "WHERE state='generating'")
            conn.execute("UPDATE preview_jobs SET queued_at=? WHERE state='queued' AND queued_at IS NULL",
                         (self.q.clock(),))
            conn.execute("UPDATE downloads SET preview_state='queued' WHERE id IN "
                         "(SELECT download_id FROM preview_jobs WHERE state='queued') "
                         "AND preview_state='generating'")

    @staticmethod
    def occupies_worker(conn):
        return conn.execute("SELECT 1 FROM preview_jobs WHERE state='generating' LIMIT 1").fetchone() is not None

    def retry_wait(self):
        with self.q.db() as conn:
            row = conn.execute("SELECT retry_at FROM preview_jobs WHERE state='queued' "
                               "ORDER BY retry_at LIMIT 1").fetchone()
        return max(0, row['retry_at'] - self.q.clock()) if row else None

    def status(self):
        with self.q.db() as conn:
            counts = {row['state']: row['count'] for row in conn.execute(
                "SELECT state,COUNT(*) AS count FROM preview_jobs WHERE state IN ('queued','generating') GROUP BY state",
            )}
        return dict(waiting=counts.get('queued', 0), generating=counts.get('generating', 0))
