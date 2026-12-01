"""Bounded dispatch for durable commands that own independent resources."""

import json
import os
import sqlite3
import threading
import time
from collections import deque
from concurrent.futures import Future
from contextlib import contextmanager
from contextvars import ContextVar
from threading import Thread


ACTIVE = ('accepted', 'running')
ACTOR_LIMIT = 16
PROCESS_LIMIT = 128
COMPATIBILITY_LIMIT = 8
COMPATIBILITY_TIMEOUT = 30
MAX_QUEUE_AGE = 24 * 60 * 60
RESOLUTION_SLOTS = 3
SLOTS = {'interactive': 3, 'download-removal': 2, 'bulk': 1, 'preferences': 1}
EXECUTION_SECONDS = {
    'interactive': 10 * 60, 'download-removal': 10 * 60, 'bulk': 60 * 60, 'preferences': 30,
}
_execution_deadline = ContextVar('command_execution_deadline', default=None)


def check_deadline():
    deadline = _execution_deadline.get()
    if deadline is not None and time.monotonic() >= deadline:
        raise TimeoutError('Command exceeded its execution deadline')


def initialize(conn):
    conn.executescript("""
        CREATE TABLE IF NOT EXISTS command_operations (
            actor_id INTEGER NOT NULL,
            mutation_id TEXT NOT NULL,
            actor_session_version INTEGER NOT NULL,
            kind TEXT NOT NULL,
            target_id TEXT NOT NULL,
            lane TEXT NOT NULL,
            payload TEXT NOT NULL,
            resources TEXT NOT NULL,
            pending_response TEXT NOT NULL,
            operation_status TEXT NOT NULL DEFAULT 'accepted',
            accepted_at REAL NOT NULL,
            PRIMARY KEY (actor_id, mutation_id),
            FOREIGN KEY (actor_id, mutation_id)
                REFERENCES mutation_receipts(actor_id, mutation_id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS command_operations_queue
            ON command_operations(operation_status, accepted_at);
    """)


class WorkerPool:
    """Execute caller-admitted work with a fixed maximum number of workers."""

    def __init__(self, max_workers, thread_name_prefix):
        self.max_workers = max_workers
        self.name = thread_name_prefix
        self.lock = threading.Lock()
        self.pending = deque()
        self.workers = 0

    def submit(self, function, *args):
        future = Future()
        with self.lock:
            self.pending.append((future, function, args))
            if self.workers < self.max_workers:
                self.workers += 1
                Thread(target=self._work, daemon=True, name=self.name).start()
        return future

    def _work(self):
        while True:
            with self.lock:
                if not self.pending:
                    self.workers -= 1
                    return
                future, function, args = self.pending.popleft()
            if future.set_running_or_notify_cancel():
                try:
                    result = function(*args)
                except BaseException as exc:
                    future.set_exception(exc)
                else:
                    future.set_result(result)


class Dispatcher:
    def __init__(self, database, write_lock, execute, publish, log):
        self.database = database
        self.write_lock = write_lock
        self.execute = execute
        self.publish = publish
        self.log = log
        self.compatibility = threading.BoundedSemaphore(COMPATIBILITY_LIMIT)
        self.condition = threading.Condition()
        self.scheduler = None
        self.executions = {}
        self.resources = set()
        self.resolving = {}
        self.resolved = {}
        self.blocked_since = {}
        self.errors = {}

    def wake(self):
        with self.condition:
            if self.scheduler is None:
                self.scheduler = Thread(target=self._dispatch, daemon=True, name='vdl-command-dispatch')
                self.scheduler.start()
            self.condition.notify_all()

    def wait(self, actor_id, mutation_id, read):
        key = (actor_id, mutation_id)
        with self.condition:
            end = time.monotonic() + COMPATIBILITY_TIMEOUT
            while True:
                result, status = read()
                if status != 202 and key not in self.executions:
                    if key in self.errors:
                        raise self.errors.pop(key)
                    return result, status
                remaining = end - time.monotonic()
                if remaining <= 0:
                    return result, status
                self.condition.wait(remaining)

    @contextmanager
    def hold_resources(self, resources):
        resources = _expand_resources(resources)
        with self.condition:
            deadline = _execution_deadline.get()
            timeout = None if deadline is None else max(0, deadline - time.monotonic())
            if not self.condition.wait_for(lambda: self.resources.isdisjoint(resources), timeout=timeout):
                raise TimeoutError('Command exceeded its execution deadline while waiting for a resource')
            self.resources.update(resources)
        try:
            yield
        finally:
            with self.condition:
                self.resources.difference_update(resources)
                self.condition.notify_all()

    def _dispatch(self):
        with self.condition:
            try:
                while True:
                    with self.database() as conn:
                        rows = [dict(row) for row in conn.execute(
                            "SELECT * FROM command_operations WHERE operation_status='accepted' ORDER BY accepted_at"
                        )]
                    if not rows and not self.executions:
                        return
                    for operation in rows:
                        key = (operation['actor_id'], operation['mutation_id'])
                        lane = operation['lane']
                        if key in self.executions:
                            continue
                        resources = self.resolved.get(key)
                        if resources is None:
                            if (key not in self.resolving
                                    and sum(active == lane for active in self.resolving.values()) < RESOLUTION_SLOTS):
                                self.resolving[key] = lane
                                Thread(target=self._resolve, args=(key, operation['resources']),
                                       daemon=True, name='vdl-command-resolve').start()
                            continue
                        if not self.resources.isdisjoint(resources):
                            self.blocked_since.setdefault(key, time.monotonic())
                            continue
                        if sum(active == lane for active in self.executions.values()) >= SLOTS[lane]:
                            continue
                        blocked_at = self.blocked_since.pop(key, None)
                        if blocked_at is not None:
                            operation['resource_wait'] = time.monotonic() - blocked_at
                        self.resources.update(resources)
                        self.executions[key] = lane
                        Thread(target=self._run, args=(operation, key, resources),
                               daemon=True, name='vdl-command-' + lane).start()
                    self.condition.wait(0.25)
            except Exception:
                self.log.warning('command dispatch outcome=retry', exc_info=False)
                # A temporary database error must not strand a committed admission.
                retry = threading.Timer(0.5, self.wake)
                retry.daemon = True
                retry.start()
            finally:
                self.scheduler = None

    def _resolve(self, key, encoded):
        try:
            resources = _expand_resources(json.loads(encoded))
            with self.condition:
                self.resolved[key] = resources
        finally:
            with self.condition:
                del self.resolving[key]
                self.condition.notify_all()

    def _claim(self, key):
        with self.write_lock, self.database() as conn:
            return conn.execute(
                "UPDATE command_operations SET operation_status='running' "
                "WHERE actor_id=? AND mutation_id=? AND operation_status='accepted'", key
            ).rowcount == 1

    def _finish(self, key, result, status, outcome, preserve_receipt):
        while True:
            try:
                with self.write_lock, self.database() as conn:
                    changed = conn.execute(
                        "UPDATE command_operations SET operation_status=? WHERE actor_id=? AND mutation_id=? "
                        "AND operation_status='running'", (outcome, *key),
                    ).rowcount
                    if changed:
                        conn.execute(
                            'UPDATE mutation_receipts SET response=?,status=?,recorded_at=? WHERE actor_id=? AND mutation_id=? '
                            'AND (status=202 OR NOT ?)',
                            (json.dumps(result), status, time.time(), *key, preserve_receipt),
                        )
                return
            except sqlite3.OperationalError as error:
                if not _is_busy(error):
                    raise
                # File effects and their journal may already be committed.
                # Retry only terminal recording while retaining this claim.
                time.sleep(0.25)

    def _run(self, operation, key, resources):
        started = time.time()
        try:
            try:
                if not self._claim(key):
                    return
            except sqlite3.OperationalError as error:
                if not _is_busy(error):
                    raise
                # The dispatcher can select the still-accepted row again.
                return
            self.publish()
            operation['payload'] = json.loads(operation['payload'])
            error = None
            try:
                if started - operation['accepted_at'] > MAX_QUEUE_AGE:
                    result, status = {'error': 'Operation exceeded its queue deadline'}, 503
                    outcome = 'interrupted'
                else:
                    token = _execution_deadline.set(time.monotonic() + EXECUTION_SECONDS[operation['lane']])
                    try:
                        result, status = self.execute(operation)
                    finally:
                        _execution_deadline.reset(token)
                    outcome = ('interrupted' if result.get('pending') or status >= 500 else
                               'cancelled' if status == 401 else
                               'failed' if status >= 400 or result.get('failed') else 'succeeded')
            except Exception as exc:
                result, status = {'error': 'Operation interrupted. Check the recorded outcome.'}, 503
                outcome, error = 'interrupted', exc
            preserve_receipt = error is not None or (
                outcome == 'interrupted' and status >= 500 and operation['kind'] in ('removal', 'download.remove', 'rename.recover')
            )
            self._finish(key, result, status, outcome, preserve_receipt)
            if error is not None:
                with self.condition:
                    # Compatibility requests still propagate application errors.
                    if len(self.errors) >= COMPATIBILITY_LIMIT:
                        self.errors.pop(next(iter(self.errors)))
                    self.errors[key] = error
            self.log.debug('command endpoint=%s operation_id=%s queue_seconds=%.3f execution_seconds=%.3f '
                           'resource_wait_seconds=%.3f outcome=%s', operation['kind'], key[1],
                           started - operation['accepted_at'], time.time() - started,
                           operation.get('resource_wait', 0), outcome)
            self.publish()
        finally:
            with self.condition:
                self.resources.difference_update(resources)
                del self.executions[key]
                self.resolved.pop(key, None)
                self.condition.notify_all()


def _is_busy(error):
    code = getattr(error, 'sqlite_errorcode', 0) or 0
    return (code & 255) in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED)



def _expand_resources(resources):
    keys = set(resources)
    for resource in tuple(keys):
        if not resource.startswith('path:'):
            continue
        path = resource.removeprefix('path:')
        real = os.path.normcase(os.path.realpath(path))
        keys.add('path:' + real)
        try:
            identity = os.stat(real)
        except OSError:
            continue
        keys.add(f'inode:{identity.st_dev}:{identity.st_ino}')
    return keys
