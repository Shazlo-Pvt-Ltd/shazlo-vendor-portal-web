#!/usr/bin/env bash
# Regenerates the hash-locked requirements of the Python services and packages:
#   requirements.txt      what a service's image installs (services only)
#   requirements-dev.txt  what services-ci, pip-audit and local development install
# Every third-party package is pinned to one version with its hashes, and pip installs them with
# --require-hashes. The repository's own projects (the project itself and packages/py-*) are never
# in a lock: they are installed from their paths with --no-deps (see requirements-shared.txt).
#
# Run it after changing a pyproject.toml's dependencies, from anywhere in the repository:
#   pip install uv && bash .github/scripts/lock-python.sh
# Versions uploaded in the last 7 days are left out, like Dependabot's cooldown, so a broken or
# compromised release has time to be pulled before it is locked. An existing lock keeps its pins
# where they still satisfy the pyproject.toml files (uv reads the output file as preferences).
#
# A security fix cannot wait a week: raise the package's lower bound in the pyproject.toml, then name
# it, and it is taken as new as it comes (everything else keeps the cooldown):
#   LOCK_NO_COOLDOWN="starlette jinja2" bash .github/scripts/lock-python.sh
# Name it again when relocking within 7 days of such a fix, or the cooldown would undo it.
# LOCK_EXCLUDE_NEWER replaces the window itself (any value uv's --exclude-newer takes).
set -euo pipefail

cd "$(dirname "$0")/../.."
export UV_PYTHON_DOWNLOADS=never

exclude=(--exclude-newer "${LOCK_EXCLUDE_NEWER:-7 days}")
now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
for package in ${LOCK_NO_COOLDOWN:-}; do
  exclude+=(--exclude-newer-package "$package=$now")
done

build=../../.github/scripts/python-build.in
py_auth=../../packages/py-auth/pyproject.toml
py_security=../../packages/py-security/pyproject.toml

compile() {
  local dir=$1 output=$2
  shift 2
  (
    cd "$dir"
    uv pip compile --quiet --universal --python-version 3.12 --generate-hashes \
      "${exclude[@]}" --custom-compile-command "bash .github/scripts/lock-python.sh" \
      --output-file "$output" "$@"
  )
  echo "$dir/$output"
}

# A service's image installs its own runtime dependencies and those of the shared packages it
# builds from their paths (its requirements-shared.txt).
compile services/identity-api requirements.txt pyproject.toml "$py_auth" "$py_security" "$build"
compile services/identity-api requirements-dev.txt --extra dev pyproject.toml "$py_auth" "$py_security" "$build"

# vendor-api's publishing end-to-end test also installs the stub receiver (services-ci).
compile services/vendor-api requirements.txt pyproject.toml "$py_auth" "$py_security" "$build"
compile services/vendor-api requirements-dev.txt --extra dev pyproject.toml "$py_auth" "$py_security" \
  ../central-stub/pyproject.toml "$build"

compile services/central-stub requirements.txt pyproject.toml "$py_security" "$build"
compile services/central-stub requirements-dev.txt --extra dev pyproject.toml "$py_security" "$build"

compile packages/py-auth requirements-dev.txt --extra dev pyproject.toml ../../.github/scripts/python-build.in
compile packages/py-security requirements-dev.txt --extra dev pyproject.toml ../../.github/scripts/python-build.in

# The auditor itself (pip-audit workflow).
compile .github/requirements pip-audit.txt pip-audit.in
