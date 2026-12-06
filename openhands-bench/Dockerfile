# Mavly OpenHands benchmark sidecar.
# The Railway service uses Root Directory `openhands-bench`, so the build
# context is that directory (not the repository root):
#   docker build -f openhands-bench/Dockerfile openhands-bench
FROM python:3.12.8-slim-bookworm@sha256:2199a62885a12290dc9c5be3ca0681d367576ab7bf037da120e564723292a2f0

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    OPENHANDS_BENCH_ROOT=/app \
    HOME=/home/bench

RUN groupadd --gid 10001 bench \
    && useradd --uid 10001 --gid 10001 --create-home bench

WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY app ./app

USER bench
EXPOSE 8080

# Readiness is configuration + import state, not a paid provider call.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD python -c "import os,urllib.request,sys; port=os.environ.get('PORT','8080'); r=urllib.request.urlopen(f'http://127.0.0.1:{port}/health', timeout=4); sys.exit(0 if r.status==200 else 1)"

CMD ["python", "-m", "app.service"]
