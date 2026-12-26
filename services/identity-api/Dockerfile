# Build from the repository root: the image includes packages/py-auth and packages/py-security.
#   docker build -f services/identity-api/Dockerfile -t identity-api .
# The base image is pinned by digest, so every build starts from the same image; Dependabot's
# docker updates move the digest (and only within Python 3.12) in a reviewed PR.
FROM python:3.12-slim@sha256:df5f432ededef71dda688441d1e57f631b2427541ac6cce5cf65da41745d3f76 AS builder
WORKDIR /build
# Third-party packages: exactly the versions and files in the service's hash-locked
# requirements.txt (.github/scripts/lock-python.sh), and only as wheels, so the build never runs a
# downloaded package's code. The locked setuptools is kept out of the image: it only builds the
# repository's own projects below.
COPY services/identity-api/requirements.txt ./
RUN pip wheel --no-cache-dir --require-hashes --only-binary :all: --wheel-dir /wheels -r requirements.txt \
 && mkdir /build-tools && mv /wheels/setuptools-*.whl /build-tools/ \
 && pip install --no-cache-dir --no-index /build-tools/setuptools-*.whl
COPY packages/py-auth ./packages/py-auth
COPY packages/py-security ./packages/py-security
COPY services/identity-api/pyproject.toml ./services/identity-api/
COPY services/identity-api/identity_api ./services/identity-api/identity_api
# shazlo-auth and shazlo-security are built from the repository copy, never fetched from an
# index: identity-api's pyproject does not list them (see requirements-shared.txt).
# --no-deps: their dependencies are the locked wheels above.
RUN pip wheel --no-cache-dir --no-deps --no-build-isolation --wheel-dir /wheels \
    ./packages/py-auth ./packages/py-security ./services/identity-api

FROM python:3.12-slim@sha256:df5f432ededef71dda688441d1e57f631b2427541ac6cce5cf65da41745d3f76
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
RUN useradd --system --uid 10001 --no-create-home app
COPY --from=builder /wheels /wheels
# Only the wheels built above (--no-index, --no-deps); pip check fails the build if the lock is
# missing something a project needs.
RUN pip install --no-cache-dir --no-index --no-deps /wheels/*.whl && pip check && rm -rf /wheels
WORKDIR /app
# Lets `alembic upgrade head` run in the container; migrations ship inside the package.
COPY services/identity-api/alembic.ini ./
# The base image's setuid and setgid programs (su, mount, passwd, ...) run with more rights than their
# caller, and nothing here needs one: take those bits off. Last, so no later step brings one back.
RUN find / -xdev -type f -perm /6000 -exec chmod a-s {} +
USER app
EXPOSE 8001
HEALTHCHECK --interval=10s --timeout=3s --retries=5 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8001/health')"
# --no-proxy-headers: uvicorn must not rewrite the client address from X-Forwarded-For on its own;
# TRUSTED_PROXIES is the only trust decision (#379). Keep it in every command that replaces this one.
CMD ["uvicorn", "identity_api.main:app", "--host", "0.0.0.0", "--port", "8001", "--no-proxy-headers"]
