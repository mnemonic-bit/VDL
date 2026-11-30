#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
engine=${CONTAINER_ENGINE:-}
if [ -z "$engine" ]; then
    if command -v docker >/dev/null 2>&1; then
        engine=docker
    elif command -v podman >/dev/null 2>&1; then
        engine=podman
    else
        echo "Container tier requires Docker or Podman" >&2
        exit 1
    fi
fi

image=${VDL_IMAGE:-vdl:local}
suffix="$$-$(date +%s)"
name="vdl-smoke-$suffix"
data_volume="vdl-smoke-data-$suffix"
media_volume="vdl-smoke-media-$suffix"
ingest_volume="vdl-smoke-ingest-$suffix"

cleanup() {
    "$engine" rm -f "$name" >/dev/null 2>&1 || true
    "$engine" volume rm "$data_volume" "$media_volume" "$ingest_volume" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

grep -qi 'HTTPS reverse proxy' "$root/README.md"
grep -qi 'non-default port' "$root/README.md"

if [ "${1:-}" = "--build" ]; then
    "$engine" build --pull -t "$image" "$root"
elif [ "${1:-}" != "" ]; then
    echo "Usage: $0 [--build]" >&2
    exit 2
fi

test "$("$engine" run --rm --entrypoint id "$image" -u)" = "10001"
test "$("$engine" run --rm --entrypoint id "$image" -g)" = "10001"
test "$("$engine" run --rm "$image" yt-dlp --version)" = "2026.08.19"
"$engine" run --rm "$image" deno --version >/dev/null
"$engine" run --rm "$image" ffmpeg -version >/dev/null
"$engine" run --rm "$image" ffprobe -version >/dev/null
"$engine" run --rm "$image" python -c \
    'import curl_cffi, yt_dlp_ejs; print("recommended Python extras: ok")'

if "$engine" run --rm --entrypoint sh "$image" -c \
    'command -v chromium || command -v chromium-browser || command -v google-chrome'; then
    echo "Unexpected browser binary in the shipping image" >&2
    exit 1
fi

"$engine" volume create "$data_volume" >/dev/null
"$engine" volume create "$media_volume" >/dev/null
"$engine" volume create "$ingest_volume" >/dev/null
"$engine" run --rm --entrypoint mkdir \
    -v "$ingest_volume:/ingest" "$image" -p /ingest/First
"$engine" run --rm --entrypoint ffmpeg \
    -v "$ingest_volume:/ingest" "$image" \
    -v error -f lavfi -i color=c=black:s=16x16:d=0.2 \
    -c:v mpeg4 -an -y /ingest/First/watched-folder.mp4
"$engine" run -d --name "$name" \
    -e VDL_INGEST_DIR=/ingest \
    -v "$data_volume:/data" -v "$media_volume:/downloads" \
    -v "$ingest_volume:/ingest:ro" "$image" >/dev/null

for attempt in $(seq 1 40); do
    if "$engine" exec "$name" python -c \
        "import urllib.request; urllib.request.urlopen('http://127.0.0.1:5000/api/health', timeout=1)" \
        >/dev/null 2>&1; then
        break
    fi
    if [ "$attempt" = "40" ]; then
        "$engine" logs "$name" >&2
        echo "Shipping container did not become healthy" >&2
        exit 1
    fi
    sleep 0.25
done

"$engine" exec -i \
    -e "VDL_EXPECT_COMPANION_SIGNED=${VDL_EXPECT_COMPANION_SIGNED-false}" \
    -e "VDL_EXPECT_COMPANION_SHA256=${VDL_EXPECT_COMPANION_SHA256-$(cut -d " " -f1 "$root/browser-extension/dist/vdl-companion-firefox.xpi.sha256")}" \
    "$name" python - <<'PY'
import hashlib
import json
import os
from pathlib import Path
import re
import urllib.error
import urllib.request
import zipfile

import vdl

identity_table = Path('/app/static/tag-identity.js').read_text(encoding='utf-8')
assert f'"{vdl.TAG_IDENTITY_VERSION}":' in identity_table, vdl.TAG_IDENTITY_VERSION

for path in ('/api/health', '/', '/static/app.js', '/static/styles.css'):
    with urllib.request.urlopen('http://127.0.0.1:5000' + path, timeout=3) as response:
        assert response.status == 200, (path, response.status)
try:
    urllib.request.urlopen('http://127.0.0.1:5000/api/library', timeout=3)
except urllib.error.HTTPError as error:
    assert error.code == 401, error.code
else:
    raise AssertionError('Library was available without authentication')

package_path = '/app/browser-extension/dist/vdl-companion-firefox.xpi'
checksum_path = package_path + '.sha256'
with urllib.request.urlopen(
    'http://127.0.0.1:5000/browser-extension/vdl-companion-firefox.xpi',
    timeout=3,
) as response:
    package = response.read()
    assert response.headers.get_content_type() == 'application/x-xpinstall'
    assert response.headers['Content-Disposition'] == (
        'inline; filename="vdl-companion-firefox.xpi"'
    )
    assert response.headers['Cache-Control'] == 'no-store'
    assert response.headers['X-Content-Type-Options'] == 'nosniff'
with urllib.request.urlopen(
    'http://127.0.0.1:5000/browser-extension/vdl-companion-firefox.xpi?download=1',
    timeout=3,
) as response:
    assert response.headers['Content-Disposition'] == (
        'attachment; filename="vdl-companion-firefox.xpi"'
    )
with open(package_path, 'rb') as bundled:
    assert package == bundled.read(), 'served XPI differs from the image artifact'
with open(checksum_path, encoding='ascii') as checksum_file:
    expected_hash = checksum_file.read().split()[0]
assert hashlib.sha256(package).hexdigest() == expected_hash
with zipfile.ZipFile(package_path) as archive:
    manifest = json.loads(archive.read('manifest.json'))
    assert manifest['browser_specific_settings']['gecko']['id'] == (
        '{9f743f7e-c0b3-4b99-9e58-6434d3c883d4}'
    )
    assert manifest['version'] == vdl.COMPANION_PACKAGE_VERSION
expected_signed = os.environ['VDL_EXPECT_COMPANION_SIGNED']
assert expected_signed in ('true', 'false'), 'explicit expected package state is required'
state = vdl._bundled_extension()
assert state is not None, 'bundled package failed integrity verification'
assert state['signed'] is (expected_signed == 'true'), state
selected_hash = os.environ['VDL_EXPECT_COMPANION_SHA256']
assert re.fullmatch(r'[0-9a-f]{64}', selected_hash), 'expected selected hash is required'
assert hashlib.sha256(package).hexdigest() == selected_hash, 'wrong selected package'


try:
    urllib.request.urlopen(
        'http://127.0.0.1:5000/api/extension/connections', timeout=3
    )
except urllib.error.HTTPError as error:
    assert error.code == 401, error.code
else:
    raise AssertionError('companion management was available without authentication')
PY

"$engine" exec -i "$name" python - <<'PY'
import json
import os
import subprocess
import time
import uuid
import http.cookiejar
import urllib.error
import urllib.parse
import urllib.request

base_url = 'http://127.0.0.1:5000'
cookies = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(
    urllib.request.HTTPCookieProcessor(cookies)
)
setup = urllib.request.Request(
    base_url + '/login',
    data=urllib.parse.urlencode({
        'username': 'admin',
        'password': 'container-test-password',
        'password_confirmation': 'container-test-password',
    }).encode(),
    method='POST',
)
opener.open(setup, timeout=3).close()

pairing_request = urllib.request.Request(
    base_url + '/api/extension/pairing-codes', data=b'', method='POST'
)
with opener.open(pairing_request, timeout=3) as response:
    pairing_code = json.load(response)['code']
companion_headers = {
    'Content-Type': 'application/json',
    'Origin': 'moz-extension://01234567-89ab-cdef-0123-456789abcdef',
    'X-VDL-Companion-Protocol': '1',
    'X-VDL-Companion-Version': '1.0.3',
}
pair_request = urllib.request.Request(
    base_url + '/api/extension/pair',
    data=json.dumps({
        'code': pairing_code,
        'origin': base_url,
        'device_label': 'Container smoke',
        'extension_version': '1.0.3',
        'protocol_version': 1,
    }).encode(),
    headers=companion_headers,
    method='POST',
)
with urllib.request.urlopen(pair_request, timeout=3) as response:
    companion_token = json.load(response)['token']
download_request = urllib.request.Request(
    base_url + '/api/extension/downloads',
    data=json.dumps({
        'schema': 1,
        'request_id': str(uuid.uuid4()),
        'page_url': 'https://container-smoke.invalid/private-video',
        'captured_at': int(time.time()),
        'cookies': [],
    }).encode(),
    headers={
        **companion_headers,
        'Authorization': 'Bearer ' + companion_token,
    },
    method='POST',
)
with urllib.request.urlopen(download_request, timeout=3) as response:
    companion_download = json.load(response)
assert companion_download['visibility'] == 'private', companion_download
with opener.open(base_url + '/api/history', timeout=3) as response:
    companion_row = next(
        row for row in json.load(response)['items']
        if row['download_id'] == companion_download['id']
    )
assert companion_row['source_type'] == 'companion', companion_row
with opener.open(base_url + '/api/current-downloads', timeout=3) as response:
    assert isinstance(json.load(response), list)

media_path = '/tmp/upload-smoke.mp4'
subprocess.run(
    [
        'ffmpeg', '-v', 'error', '-f', 'lavfi',
        '-i', 'color=c=black:s=16x16:d=0.2',
        '-c:v', 'mpeg4', '-an', '-y', media_path,
    ],
    check=True,
)
with open(media_path, 'rb') as media:
    payload = media.read()

start = urllib.request.Request(
    base_url + '/api/upload',
    data=json.dumps({
        'filename': 'container-upload.mp4',
        'filesize': len(payload),
    }).encode(),
    headers={'Content-Type': 'application/json'},
    method='POST',
)
with opener.open(start, timeout=3) as response:
    upload_id = json.load(response)['id']
transfer = urllib.request.Request(
    f'{base_url}/api/upload/{upload_id}',
    data=payload,
    headers={'Content-Type': 'video/mp4'},
    method='PUT',
)
opener.open(transfer, timeout=10).close()
with opener.open(base_url + '/api/library') as response:
    uploaded = next(row for row in json.load(response) if row['id'] == upload_id)
assert uploaded['status'] == 'finished', uploaded
assert uploaded['source_type'] == 'upload', uploaded
assert uploaded['resolution'] == '16p', uploaded
for _attempt in range(20):
    with opener.open(base_url + '/api/library') as response:
        watched = next(
            (
                row for row in json.load(response)
                if row['title'] == 'watched-folder'
            ),
            None,
        )
    if watched is not None:
        break
    time.sleep(0.25)
assert watched is not None, 'watched-folder.mp4 was not ingested'
assert watched['status'] == 'finished', watched
assert watched['source_type'] == 'upload', watched
assert watched['resolution'] == '16p', watched
assert watched['tags'] == ['First'], watched
remove = urllib.request.Request(
    f'{base_url}/api/remove/{upload_id}',
    data=b'',
    method='POST',
)
try:
    opener.open(remove, timeout=3).close()
except urllib.error.HTTPError as error:
    with error:
        body = error.read(4096).decode('utf-8', errors='replace').strip()
    raise AssertionError(
        f'{remove.get_method()} {remove.selector} returned HTTP {error.code}: '
        f'{body or error.reason!r}'
    ) from error
PY

# A source added after the startup snapshot must wait for a restart.
"$engine" run --rm --entrypoint sh \
    -v "$ingest_volume:/ingest" "$image" -c \
    'mkdir -p /ingest/Second && cp /ingest/First/watched-folder.mp4 /ingest/Second/watched-folder.mp4'
"$engine" exec -i "$name" python - <<'PY'
import http.cookiejar
import json
import urllib.parse
import urllib.request

base_url = 'http://127.0.0.1:5000'
opener = urllib.request.build_opener(
    urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar())
)
opener.open(urllib.request.Request(
    base_url + '/login',
    data=urllib.parse.urlencode({
        'username': 'admin', 'password': 'container-test-password',
    }).encode(),
    method='POST',
), timeout=3).close()
with opener.open(base_url + '/api/library', timeout=3) as response:
    rows = [row for row in json.load(response) if row['title'] == 'watched-folder']
assert len(rows) == 1, rows
assert rows[0]['tags'] == ['First'], rows
PY

"$engine" exec -i "$name" python - <<'PY'
import json
import http.cookiejar
import sqlite3
import time
import urllib.parse
import urllib.request

base_url = 'http://127.0.0.1:5000'
cookies = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(
    urllib.request.HTTPCookieProcessor(cookies)
)
login = urllib.request.Request(
    base_url + '/login',
    data=urllib.parse.urlencode({
        'username': 'admin',
        'password': 'container-test-password',
    }).encode(),
    method='POST',
)
opener.open(login, timeout=3).close()

request = urllib.request.Request(
    base_url + '/api/preferences',
    data=json.dumps({'theme': 'dark'}).encode(),
    headers={'Content-Type': 'application/json'},
)
opener.open(request, timeout=3).close()
with open('/downloads/persist.mp4', 'wb') as output:
    output.write(b'persistent media')
with sqlite3.connect('/data/downloads.db') as connection:
    connection.execute(
        "INSERT INTO downloads(id, url, status, progress, created_at, filename, finished_at) "
        "VALUES (?, ?, 'finished', '100%', ?, ?, ?)",
        ('persist1', 'https://fixture.invalid/persist', time.time(), '/downloads/persist.mp4', time.time()),
    )
PY

"$engine" rm -f "$name" >/dev/null
"$engine" run -d --name "$name" \
    -e VDL_INGEST_DIR=/ingest \
    -v "$data_volume:/data" -v "$media_volume:/downloads" \
    -v "$ingest_volume:/ingest:ro" "$image" >/dev/null
for attempt in $(seq 1 40); do
    if "$engine" exec "$name" python -c \
        "import urllib.request; urllib.request.urlopen('http://127.0.0.1:5000/api/health', timeout=1)" \
        >/dev/null 2>&1; then
        break
    fi
    sleep 0.25
done
"$engine" exec -i "$name" python - <<'PY'
import json
import http.cookiejar
import os
import re
import sqlite3
import time
import urllib.parse
import urllib.request

base_url = 'http://127.0.0.1:5000'
cookies = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(
    urllib.request.HTTPCookieProcessor(cookies)
)
login = urllib.request.Request(
    base_url + '/login',
    data=urllib.parse.urlencode({
        'username': 'admin',
        'password': 'container-test-password',
    }).encode(),
    method='POST',
)
opener.open(login, timeout=3).close()

with opener.open(base_url + '/api/preferences') as response:
    assert json.load(response)['theme'] == 'dark'
for attempt in range(40):
    with opener.open(base_url + '/api/library') as response:
        history = json.load(response)
    imports = [row for row in history if row['title'] == 'watched-folder']
    if len(imports) == 2:
        break
    time.sleep(0.25)
assert any(row['id'] == 'persist1' for row in history)
assert len(imports) == 2, history
assert {tuple(row['tags']) for row in imports} == {('First',), ('Second',)}, imports
with sqlite3.connect('/data/downloads.db') as connection:
    paths = [connection.execute(
        'SELECT filename, display_filename FROM downloads WHERE id = ?',
        (row['id'],),
    ).fetchone() for row in imports]
assert len({path for path, _display in paths}) == 2, paths
for path, display in paths:
    assert re.fullmatch(r'watched-folder--[0-9a-f]{12}\.mp4', os.path.basename(path)), path
    assert display == 'watched-folder.mp4', display
    assert os.path.isfile(path), path
for attempt in range(40):
    with opener.open(base_url + '/api/duplicates') as response:
        duplicate_info = json.load(response)
    groups = duplicate_info['groups']
    if any({item['id'] for item in group['items']} ==
           {row['id'] for row in imports} for group in groups):
        break
    time.sleep(0.25)
assert any({item['id'] for item in group['items']} ==
           {row['id'] for row in imports} for group in groups), duplicate_info
with opener.open(base_url + '/api/file/persist1') as response:
    assert response.read() == b'persistent media'
PY

# Receipts survive a second restart: neither mounted source is imported again.
"$engine" rm -f "$name" >/dev/null
"$engine" run -d --name "$name" \
    -e VDL_INGEST_DIR=/ingest \
    -v "$data_volume:/data" -v "$media_volume:/downloads" \
    -v "$ingest_volume:/ingest:ro" "$image" >/dev/null
for attempt in $(seq 1 40); do
    if "$engine" exec "$name" python -c \
        "import urllib.request; urllib.request.urlopen('http://127.0.0.1:5000/api/health', timeout=1)" \
        >/dev/null 2>&1; then
        break
    fi
    sleep 0.25
done
"$engine" exec -i "$name" python - <<'PY'
import http.cookiejar
import json
import urllib.parse
import urllib.request

base_url = 'http://127.0.0.1:5000'
opener = urllib.request.build_opener(
    urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar())
)
opener.open(urllib.request.Request(
    base_url + '/login',
    data=urllib.parse.urlencode({
        'username': 'admin', 'password': 'container-test-password',
    }).encode(),
    method='POST',
), timeout=3).close()
with opener.open(base_url + '/api/library', timeout=3) as response:
    rows = [row for row in json.load(response) if row['title'] == 'watched-folder']
assert len(rows) == 2, rows
assert {tuple(row['tags']) for row in rows} == {('First',), ('Second',)}, rows
PY

# Mount only test code; application code remains the immutable /app payload
# from the shipping image while the generated media stays temporary.
"$engine" run --rm \
    -e VDL_RUN_MEDIA=1 -e VDL_REQUIRE_MEDIA_TOOLS=1 \
    -e PYTHONPATH=/app:/workspace \
    -v "$root/tests:/workspace/tests:ro" \
    -w /app "$image" python -m unittest -v \
    tests.integration.test_real_media.RealMediaIntegrationTest.test_dash_merge_stored_path_playback_rename_and_removal

# Exercise the shipping application's lifecycle and partial-file cleanup
# through the same deterministic seams as the fast tier. Mounting only tests
# ensures these checks cannot accidentally substitute workspace app code for
# the immutable code installed in the image.
"$engine" run --rm \
    -e PYTHONPATH=/app:/workspace \
    -v "$root/tests:/workspace/tests:ro" \
    -w /app "$image" python -m unittest -v \
    tests.test_download_lifecycle.DownloadLifecycleTest.test_pause_unpause_and_stop_apply_only_to_active_workers \
    tests.test_download_lifecycle.DownloadLifecycleTest.test_resume_accepts_only_resumable_rows_and_keeps_the_id \
    tests.test_cancelled_cleanup.CancelledDownloadCleanupTest.test_remove_cancelled_download_deletes_its_partial_files \
    tests.test_cancelled_cleanup.CancelledDownloadCleanupTest.test_remove_uses_worker_directory_after_preference_changes

echo "VDL shipping-container smoke checks passed for $image"
