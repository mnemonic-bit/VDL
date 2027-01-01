# Keep tag names beside immutable indexes so monthly refreshes remain readable.
FROM docker.io/denoland/deno:bin-2.9.10@sha256:dcadea25f8b10026c9242f00d966e51563ef3adaee5d25cc9d2ae416835980c6 AS deno
FROM docker.io/library/python:3.15-slim@sha256:94d3426f1def7db4a106a232ac121bfd975393e5dfd40a619b955fae45fe7913

ARG VDL_UID=10001
ARG VDL_GID=10001

ENV DOWNLOADS_DIR=/downloads \
    DOWNLOADS_DB=/data/downloads.db \
    HOST=0.0.0.0 \
    PORT=5000 \
    FLASK_DEBUG=0 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    DENO_NO_UPDATE_CHECK=1 \
    DENO_NO_PROMPT=1 \
    DENO_DIR=/home/vdl/.cache/deno \
    XDG_CACHE_HOME=/home/vdl/.cache

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        ffmpeg \
        tini \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid "${VDL_GID}" vdl \
    && useradd --uid "${VDL_UID}" --gid vdl --create-home --home-dir /home/vdl vdl \
    && install -d -o vdl -g vdl /data /downloads /ingest /home/vdl/.cache/deno

COPY --from=deno /deno /usr/local/bin/deno

WORKDIR /app

COPY requirements-container.in requirements-container.constraints requirements-container.txt ./
RUN python -m pip install --no-cache-dir --require-hashes -r requirements-container.txt

# Runtime source is deliberately allow-listed instead of copying the repository.
COPY vdl.py command_dispatch.py url_probe.py asset_generation.py preview_jobs.py preview_maintenance.py cache_retirement.py cache_inventory.py download_bandwidth.py download_watchdog.py download_history.py docker-entrypoint.sh VERSION ./
COPY templates/ templates/
COPY static/ static/
COPY browser-extension/dist/vdl-companion-firefox.xpi browser-extension/dist/vdl-companion-firefox.xpi.sha256 ./browser-extension/dist/
RUN cd /app/browser-extension/dist \
    && sha256sum -c vdl-companion-firefox.xpi.sha256
RUN chmod 0555 /app/docker-entrypoint.sh \
    && chmod -R a-w /app

VOLUME ["/downloads", "/data"]
EXPOSE 5000

USER 10001:10001

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD python -c "import json, os, urllib.request; response = urllib.request.urlopen('http://127.0.0.1:' + os.environ.get('PORT', '5000') + '/api/health', timeout=3); assert response.status == 200 and json.load(response).get('ok') is True"

ENTRYPOINT ["/usr/bin/tini", "--", "/app/docker-entrypoint.sh"]
CMD ["python", "vdl.py"]
