# Build from the repository root: the image includes packages/py-security and the contract schemas.
#   docker build -f services/central-stub/Dockerfile -t central-stub .
# The base image is pinned by digest, so every build starts from the same image; Dependabot's
# docker updates move the digest (and only within Python 3.12) in a reviewed PR.
FROM python:3.12-slim@sha256:df5f432ededef71dda688441d1e57f631b2427541ac6cce5cf65da41745d3f76 AS builder
WORKDIR /build
# Third-party packages: exactly the versions and files in the service's hash-locked
# requirements.txt (.github/scripts/lock-python.sh), and only as wheels, so the build never runs a
# downloaded package's code. The locked setuptools is kept out of the image: it only builds the
# repository's own projects below.
COPY services/central-stub/requirements.txt ./
RUN pip wheel --no-cache-dir --require-hashes --only-binary :all: --wheel-dir /wheels -r requirements.txt \
 && mkdir /build-tools && mv /wheels/setuptools-*.whl /build-tools/ \
 && pip install --no-cache-dir --no-index /build-tools/setuptools-*.whl
COPY packages/py-security ./packages/py-security
COPY services/central-stub/pyproject.toml ./services/central-stub/
COPY services/central-stub/central_stub ./services/central-stub/central_stub
# --no-deps: their dependencies are the locked wheels above.
RUN pip wheel --no-cache-dir --no-deps --no-build-isolation --wheel-dir /wheels \
    ./packages/py-security ./services/central-stub

FROM python:3.12-slim@sha256:df5f432ededef71dda688441d1e57f631b2427541ac6cce5cf65da41745d3f76
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 CONTRACT_DIR=/app/contract
RUN useradd --system --uid 10001 --no-create-home app
COPY --from=builder /wheels /wheels
# Only the wheels built above (--no-index, --no-deps); pip check fails the build if the lock is
# missing something a project needs.
RUN pip install --no-cache-dir --no-index --no-deps /wheels/*.whl && pip check && rm -rf /wheels
WORKDIR /app
# The one source of truth for the event schemas is docs/adr/0003-contract (not a copy in the repo).
COPY docs/adr/0003-contract/schemas /app/contract/schemas
# The base image's setuid and setgid programs (su, mount, passwd, ...) run with more rights than their
# caller, and nothing here needs one: take those bits off. Last, so no later step brings one back.
RUN find / -xdev -type f -perm /6000 -exec chmod a-s {} +
USER app
EXPOSE 8003
HEALTHCHECK --interval=10s --timeout=3s --retries=5 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8003/health')"
CMD ["uvicorn", "central_stub.main:app", "--host", "0.0.0.0", "--port", "8003", "--no-proxy-headers"]
