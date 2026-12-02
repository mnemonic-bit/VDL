#!/usr/bin/env python3
"""Verify that accepted preview work and outcome logs survive container replacement."""

import argparse
import json
import os
import shutil
import subprocess
import time
import uuid


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--image', default=os.environ.get('VDL_IMAGE', 'vdl:local'))
    parser.add_argument('--engine', default=os.environ.get('CONTAINER_ENGINE')
                        or shutil.which('podman') or shutil.which('docker'))
    args = parser.parse_args()
    if not args.engine:
        parser.error('Docker or Podman is required')
    suffix = uuid.uuid4().hex[:12]
    name = 'vdl-preview-maintenance-' + suffix
    volumes = ['vdl-preview-data-' + suffix, 'vdl-preview-media-' + suffix]

    def run(*command, script=None, check=True):
        result = subprocess.run([args.engine, *command], input=script,
                                capture_output=True, text=True)
        if check and result.returncode:
            raise RuntimeError(f'Container command failed: {command}: {result.stderr}')
        return result.stdout.strip()

    mounts = ['-v', volumes[0] + ':/data', '-v', volumes[1] + ':/downloads']

    def offline(script):
        return run('run', '--rm', '-i', '--network', 'none', *mounts,
                   '--entrypoint', 'python', args.image, '-', script=script)

    def start():
        run('run', '--detach', '--name', name, '--network', 'none', *mounts, args.image)
        for _attempt in range(80):
            probe = subprocess.run([args.engine, 'exec', name, 'python', '-c',
                                    "import urllib.request; urllib.request.urlopen('http://127.0.0.1:5000/api/health',timeout=1)"],
                                   capture_output=True)
            if probe.returncode == 0:
                return
            status = run('inspect', '--format', '{{.State.Running}}', name)
            if status != 'true':
                raise AssertionError(run('logs', name))
            time.sleep(0.1)
        raise AssertionError('Container did not become healthy: ' + run('logs', name))

    def status(*, request_preview=False):
        return json.loads(run('exec', '-i', name, 'python', '-', str(request_preview), script="""
import http.cookiejar, json, sys, urllib.parse, urllib.request
cookies = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cookies))
base = 'http://127.0.0.1:5000'
with opener.open(urllib.request.Request(base + '/login', data=urllib.parse.urlencode(
    {'username':'admin','password':'preview-restart-password'}).encode(),method='POST')) as response:
    assert not response.url.endswith('/login'), response.read().decode()
if sys.argv[1] == 'True':
    request = urllib.request.Request(base + '/api/preview/restart1/demand', method='POST')
    with opener.open(request) as response:
        assert json.load(response)['assets']['restart1']['montage'] == 'queued'
with opener.open(base + '/api/preview-maintenance') as response:
    status = json.load(response)
with opener.open(base + '/api/system/logs') as response:
    logs = json.load(response)
print(json.dumps({'status':status,'logs':logs}))
"""))

    def remove():
        run('rm', '--force', name, check=False)

    try:
        for volume in volumes:
            run('volume', 'create', volume)
        offline("""
import shutil, subprocess
from datetime import datetime, timezone
import vdl
vdl.init_db()
vdl.db_set_initial_admin_password(vdl.db_get_initial_admin()['id'], 'preview-restart-password')
source = '/downloads/restart.mp4'
subprocess.run(['ffmpeg','-v','error','-f','lavfi','-i','color=c=blue:s=160x90:r=12:d=30',
                '-c:v','libx264','-threads','1','-pix_fmt','yuv420p','-an','-y',source],check=True)
vdl.db_insert_download('restart1','https://fixture.invalid/restart')
vdl.db_update_download('restart1',status='finished',filename=source,output_dir='/downloads')
entry = vdl.db_get_download('restart1')
queue = vdl._get_asset_queue()
legacy = vdl._preview_path(entry,version=vdl._PREVIEW_CACHE_VERSION-1)
shutil.copyfile(source,legacy)
with open(vdl._thumbnail_path(entry),'wb') as output:
    output.write(b'persisted thumbnail')
with vdl._db_lock,vdl.db() as conn:
    conn.execute("INSERT INTO generated_assets(download_id,kind,version,source,state) VALUES (?,'montage',?,?,'ready')",
                 (entry['id'],vdl._PREVIEW_CACHE_VERSION-1,queue._identity(source)))
queue.register(entry)
with vdl._db_lock, vdl.db() as conn:
    conn.execute(
        "INSERT INTO system_logs(timestamp,severity,event_type,component,lifecycle_state,"
        "message,data,counters) VALUES (?,'info','finished',"
        "'Preview cache','completed','Historical pass retained.','{}','{}')",
        (datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z'),),
    )
""")
        start()
        initial = status()
        assert initial['status']['waiting'] == initial['status']['generating'] == 0, initial
        assert [row['event_type'] for row in initial['logs']['items']] == ['finished'], initial
        run('stop', '--time', '10', name)
        remove()
        offline("""
import time, vdl
queue = vdl._get_asset_queue()
entry = vdl.db_get_download('restart1')
queue.clock = lambda: time.time() + 3600
queue.generate = lambda *_: False
assert queue.request_preview(entry) == 'queued'
assert queue.step()
assert queue.maintenance_status()['waiting'] == 1
""")

        start()
        queued = status(request_preview=True)
        assert queued['status']['waiting'] == 1 and queued['status']['generating'] == 0, queued
        assert queued['logs'] == initial['logs'], queued
        run('stop', '--time', '10', name)
        remove()
        start()
        resumed = status()
        assert resumed == queued, resumed
        run('kill', '--signal', 'KILL', name)
        remove()
        start()
        restarted = status()
        assert restarted == queued, restarted
        run('stop', '--time', '10', name)
        remove()
        offline("""
import vdl
with vdl._db_lock, vdl.db() as conn:
    conn.execute("UPDATE preview_jobs SET retry_at=0 WHERE download_id='restart1'")
""")
        start()
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            completed = status()
            if completed['status']['waiting'] == completed['status']['generating'] == 0:
                break
            time.sleep(0.1)
        assert completed['status']['waiting'] == completed['status']['generating'] == 0, completed
        assert [row['event_type'] for row in completed['logs']['items']] == [
            'preview_published', 'finished',
        ], completed
        run('stop', '--time', '10', name)
        remove()
        start()
        assert status() == completed
        print('Accepted preview work and one publication log survived graceful and abrupt container replacement.')
    finally:
        remove()
        for volume in volumes:
            run('volume', 'rm', '--force', volume, check=False)


if __name__ == '__main__':
    main()
