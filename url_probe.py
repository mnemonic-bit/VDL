"""Bound yt-dlp extraction and keep probe input out of process arguments."""

import json
import os
import signal
import subprocess
import sys
from pathlib import Path

import yt_dlp


MAX_RESPONSE_BYTES = 1024 * 1024


def summarize_formats(info_dict):
    """Reduce yt-dlp's info_dict['formats'] to a compact, JSON-serialisable
    list of descriptors. Only the fields useful for display or future
    fallback-format selection are kept; per-format URLs and cookies are
    intentionally dropped.

    Returns None if no formats are listed (e.g. extractors that yield a
    single direct URL without a format table).
    """
    if not info_dict:
        return None
    raw = info_dict.get('formats') or []
    if not raw:
        return None
    out = []
    for f in raw:
        if not isinstance(f, dict):
            continue
        out.append({
            'format_id':   f.get('format_id'),
            'ext':         f.get('ext'),
            'resolution':  f.get('resolution') or (
                f"{f.get('width')}x{f.get('height')}"
                if f.get('width') and f.get('height') else None
            ),
            'height':      f.get('height'),
            'fps':         f.get('fps'),
            'vcodec':      f.get('vcodec'),
            'acodec':      f.get('acodec'),
            'abr':         f.get('abr'),
            'tbr':         f.get('tbr'),
            'filesize':    f.get('filesize') or f.get('filesize_approx'),
            'format_note': f.get('format_note'),
            'protocol':    f.get('protocol'),
            'format':      f.get('format'),  # human-readable summary line
        })
    return out


class _QuietLogger:
    # The parent publishes generic error messages. Extractor output can repeat
    # the source URL and may interfere with the JSON protocol on stdout.
    def debug(self, _message):
        pass

    warning = error = debug


def extract(url, options):
    with yt_dlp.YoutubeDL(dict(options, logger=_QuietLogger())) as probe:
        info = probe.extract_info(url, download=False)
    formats = summarize_formats(info)
    heights, extensions = set(), set()
    for item in formats or []:
        try:
            height = int(item.get('height'))
        except (TypeError, ValueError):
            height = 0
        if height > 0:
            heights.add(height)
        if item.get('ext'):
            extensions.add(item['ext'])
    return {
        'title': info.get('title') or info.get('fulltitle'),
        'resolutions': [f'{height}p' for height in sorted(heights, reverse=True)],
        'containers': sorted(extensions, key=lambda ext: (ext != 'mp4', ext)),
        'formats': formats,
    }


def extract_with_deadline(url, options, timeout):
    process_group = os.name == 'posix'
    with subprocess.Popen(
            [sys.executable, str(Path(__file__).resolve())],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            start_new_session=process_group) as process:
        try:
            output, _ = process.communicate(
                json.dumps({'url': url, 'options': options}).encode(), timeout=timeout,
            )
        except subprocess.TimeoutExpired:
            # Extractors can start helpers such as a JavaScript runtime. Stop
            # those jobs with the extractor so a deadline frees the worker slot.
            if process_group:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            else:
                process.kill()
            process.communicate()
            raise
        if process.returncode:
            raise ValueError('URL extraction failed')
    return json.loads(output)


if __name__ == '__main__':
    data = json.load(sys.stdin)
    encoded = json.dumps(extract(data['url'], data['options'])).encode()
    if len(encoded) > MAX_RESPONSE_BYTES:
        sys.exit(1)
    sys.stdout.buffer.write(encoded)
