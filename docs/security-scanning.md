# Security scanning

What scans this repository in GitHub Actions, when, where the results appear, and what to do with a
finding. Every action is pinned to the full commit SHA of a released tag, and every downloaded
binary is checked against the SHA-256 published with its release. Every job declares its own
`permissions` (except apps-ci's `audit`, which keeps that workflow's read-only default), and none
needs a secret or depends on Dependabot alerts or GitHub secret scanning being enabled.
`dependency-review` does need the repository's **Dependency graph** (Settings > Code security):
without it, that job fails on every pull request with "Dependency review is not supported on this
repository".

**Pull requests from forks** run these workflows too, but GitHub gives them a read-only token, and
an upload to code scanning needs `security-events: write`. So on a fork's pull request `osv-scanner`
and `zizmor` skip the upload and put their findings in the run (summary and log) instead. CodeQL's
required `Analyze` checks upload too, and GitHub's documentation does not say how that behaves for
a fork. If they fail on an outside contributor's pull request, a maintainer can push the branch to this
repository and open the pull request from there.

## What runs

| Workflow (job) | Tool | Runs on | Fails the run when | Results |
|---|---|---|---|---|
| `codeql.yml` (`Analyze (actions)`, `Analyze (javascript-typescript)`, `Analyze (python)`) | CodeQL, `security-extended` queries | every PR, push to `main`, Mondays 03:30 UTC | never by itself; the `review_CI/CD` ruleset blocks merging a PR that adds a medium-or-higher CodeQL alert | Security > Code scanning, PR annotations |
| `dependency-review.yml` | GitHub dependency review | every PR | the PR adds a dependency with a high or critical vulnerability (any scope), or a runtime dependency under GPL or AGPL | job log and run summary |
| `osv-scanner.yml` | OSV-Scanner | every PR, push to `main`, Mondays 04:00 UTC | the scan cannot run (findings are reported, not failed) | Security > Code scanning (tool `osv-scanner`), run summary |
| `pip-audit.yml` (`pip-audit (<project>)`) | pip-audit | every PR, push to `main`, Mondays 04:15 UTC | a PR that changes a Python `pyproject.toml` or `requirements*.txt` leaves a known vulnerability; otherwise it reports only | job log and run summary |
| `secret-scan.yml` (`gitleaks`) | gitleaks | every PR (its commits), push to `main` (the pushed commits), Mondays 04:30 UTC (all history, all branches); each time also every file as it is | the allowlist test fails, or a secret is found that `.gitleaks.toml` does not allow | job log (values redacted) |
| `workflow-lint.yml` (`zizmor`) | zizmor | PRs and `main` pushes that change `.github/workflows/`, `.github/scripts/` or `dependabot.yml`, Mondays 05:00 UTC | never (reporting) | Security > Code scanning (tool `zizmor`) |
| `workflow-lint.yml` (`actionlint`) | actionlint and shellcheck | same as zizmor | any error in a workflow or in a script in `.github/scripts/` | job log |
| `scorecard.yml` | OpenSSF Scorecard | Mondays 04:45 UTC on `main`, manual | never (reporting); results are not published to the Scorecard API | Security > Code scanning (tool `Scorecard`) |
| `apps-ci.yml` (`audit`) | `npm audit` | PRs that change an npm manifest or lockfile | a moderate or higher advisory | job log |

Python code is also linted by ruff's `S` rules (flake8-bandit) in `services-ci`, configured in
`services/ruff.toml`, so Bandit is not run separately. Dependabot (`.github/dependabot.yml`) proposes
updates for npm, pip, GitHub Actions, the services' Dockerfiles and `docker-compose.yml`, each after
a 7-day cooldown. The images in `docker-compose.yml` are pinned by digest beside their tag
(`postgres:16@sha256:...`), so a tag that moves upstream changes nothing locally or in the compose
CI jobs until Dependabot's update, which changes both, is reviewed. `services-ci`'s Postgres and
Redis containers use the same digests; Dependabot does not update those, so copy the new digest into
`services-ci.yml` on its pull request (a contract test fails until they match).

No job scans the operating-system packages inside the services' images. Dependabot moves the base
image's digest weekly, which is how Debian's fixes arrive, and the images keep no setuid or setgid
program and run without capabilities (`docker-compose.yml`, [go-live.md](go-live.md)), which
`services-ci`'s `compose` job checks in the built images.

What each one covers:

- **CodeQL** reads the TypeScript/JavaScript and Python source and the workflow files. The
  `security-extended` suite adds lower-precision security queries to the default ones (for example
  log injection, partial server-side request forgery, and code injection in workflows).
- **dependency-review** compares the dependency graph of the PR's base and head, so only what the
  PR adds can fail it. A dependency that is already on `main` never does.
- **OSV-Scanner** reads `package-lock.json`, `app/package-lock.json`, `backend/package-lock.json` and
  the device tests' tools in `.github/requirements/*/package-lock.json`, and each Python project's hash-locked `requirements.txt` (what a service's image installs) and
  `requirements-dev.txt` (what CI installs). An alert names the project by its lock's path.
- **pip-audit** audits the same Python locks as they are (`--disable-pip`: nothing installed or
  resolved). The locks hold every third-party package and nothing else: the repository's own
  packages install from their paths with `--no-deps`, and `services-ci` runs `pip check` to prove
  the locks satisfy each `pyproject.toml`. pip-audit itself is installed from
  `.github/requirements/pip-audit.txt`, hash-locked too.
- **gitleaks** uses its default rules plus one for connection strings with an inline password
  (`mongodb://`, `postgresql://`, `redis://`, ...). Before scanning, the job runs
  `.github/scripts/check-gitleaks-allowlist.sh`, which checks that each allowlisted test value is
  allowed only in its own file, that another password or secret in those files is still reported,
  and that local-looking hosts (`localhost`, `postgres`, `*.example`, ...) get no free pass. An
  inline gitleaks comment allows nothing (`--ignore-gitleaks-allow`), what a merge commit itself
  changed is scanned too (`--diff-merges=remerge`), files git takes for binary are read as text
  (`--text`), SVG, PDF, glTF and `.bin` files, which the default rules skip by name, are scanned in
  a step of their own, and the files of the checkout are scanned as well as the commits. A merge of more than
  two parents fails the job, because git cannot show what it changed: merge the branches one at a
  time. A whole-history scan leaves out two large binaries in the old history (named in the
  workflow), which take many minutes to read as text; a pull request that touches them is scanned.
- **zizmor** looks for template injection, excessive permissions, unpinned actions, persisted
  credentials, risky triggers and similar workflow problems; **actionlint** for mistakes.

Downloaded tools (OSV-Scanner, gitleaks, actionlint) are pinned by version and SHA-256 in the
workflow's `env`; Dependabot does not update them, so bump the version and the checksum together
from the release's checksums file.

## Triage

**CodeQL alert on a PR.** Fix the code. If the alert is a false positive, dismiss it in the alert
with the reason ("False positive" or "Used in tests") and a comment saying why; the dismissal is
recorded and the ruleset then lets the PR merge. Do not disable a query for the whole repository
to get one PR through.

**dependency-review failure.** Pick a version without the vulnerability (the summary shows the
first patched version). If none exists and the risk is accepted, add the advisory to
`allow-ghsas` in `dependency-review.yml` with a comment saying why and until when. For a licence
failure, choose another package; an exception for one package goes in
`allow-dependencies-licenses` (as a purl) with a comment saying why.

**OSV-Scanner or pip-audit finding.** Update the package (for npm, `npm update <pkg>` or a
Dependabot PR; for Python, raise the lower bound in `pyproject.toml`, then relock with the fixed
package exempt from the 7-day cooldown: `LOCK_NO_COOLDOWN="<package>" bash .github/scripts/lock-python.sh`). For an advisory that does not
apply, an `osv-scanner.toml` next to the lockfile can ignore one vulnerability ID with a reason and
an expiry date (`[[IgnoredVulns]]`, `id`, `ignoreUntil`, `reason`); dismiss the code scanning alert
with the same reason. pip-audit takes `--ignore-vuln <id>` in `pip-audit.yml`, also with a comment.

**gitleaks finding.** Treat it as real until shown otherwise:

1. If it is a real credential, revoke or rotate it at the provider **first**: once pushed, it is
   public in this repository's history, and removing the file does not change that.
2. Then remove it from the code (read it from the environment instead), and if needed rewrite
   history, which is a separate decision for the repository owners.
3. A finding that remains in history after the credential is rotated can be silenced by adding its
   fingerprint (printed by `gitleaks git --report-path` as `Fingerprint`, `<commit>:<file>:<rule>:<line>`)
   to a `.gitleaksignore` file at the repository root, with a comment naming the rotation. The file
   does not exist yet: the first such finding creates it.
4. Only a value that is deliberately committed test or demo data goes in `.gitleaks.toml`, with
   `condition = "AND"`, the exact file path and the exact value (see the entries there). Never
   allowlist a whole file, directory or rule.
   - A value that one of the default rules reports goes in a global `[[allowlists]]` entry **with
     `targetRules`** naming that rule (the finding's `RuleID`). Without `targetRules`, gitleaks skips
     the entry's paths entirely for every rule, whatever its `condition`, so any other secret in
     those files would go unreported.
   - A connection string goes under the `connection-uri-with-password` rule's own
     `[[rules.allowlists]]`, matching the whole URI up to the host (`regexTarget = "match"`).
   - Add an `allow` case and a `report` case for it to `.github/scripts/check-gitleaks-allowlist.sh`,
     and run that script locally: `bash .github/scripts/check-gitleaks-allowlist.sh path/to/gitleaks`.

Run it locally the same way CI does (with the released binary, checksum checked):

```bash
gitleaks git . --config .gitleaks.toml --redact --ignore-gitleaks-allow --log-opts="--diff-merges=remerge --text origin/main..HEAD"   # your branch
gitleaks git . --config .gitleaks.toml --redact --ignore-gitleaks-allow --log-opts="--diff-merges=remerge --text --all --full-history -- . :(exclude)app/public/shopping-bag.glb :(exclude)app/public/app-release.apk"   # everything
```

**zizmor or Scorecard alert.** Fix the workflow (zizmor's audit documentation explains each
finding and usually the fix). If a finding is intended, add an inline
`# zizmor: ignore[<audit>]` comment on that line with the reason. Scorecard checks that need a
repository setting (branch protection, code review) are fixed in Settings, not in code.

## Repository settings

`dependency-review` needs one of them:

- **Dependency graph**: the dependency review API it calls compares the graphs of the PR's base
  and head, and answers only when the graph is enabled.

The other workflows deliberately do not depend on these settings, but enabling them in Settings >
Code security adds coverage the workflows cannot give:

- **Dependabot alerts** and **Dependabot security updates**: alerts for vulnerable dependencies on
  `main` as advisories are published, and fix PRs that skip the cooldown.
- **Secret scanning** and **push protection**: GitHub's provider-verified patterns, and blocking a
  push that contains a secret before it reaches the repository (gitleaks can only report afterwards).
- **Private vulnerability reporting**, so a reporter has a private channel.

## Scorecard checks that code cannot fix

These Scorecard results are settings or history, so only an organization admin can clear them:

- **Branch-Protection**: in main's ruleset, apply the rules to administrators (no bypass), dismiss
  stale approvals on a new push, require approval of the most recent push, require review from Code
  Owners (`.github/CODEOWNERS` names them) and two approving reviews.
- **CII-Best-Practices**: register the project at <https://www.bestpractices.dev> and earn the
  passing badge (most answers are in this document, `SECURITY.md` and `docs/testing.md`).
- **Code-Review**: counts how many of the last changesets were approved before merging; it rises
  as unreviewed merges age out, so keep every merge reviewed.

The others are fixed in code and tested by `test/contracts/pinned-dependencies.test.js` (run on every
pull request by apps-ci's `contracts` job, which an admin should make a required check): the
services' Dockerfiles pin their base image by digest, every `pip install` is hash-locked or a local path with `--no-deps`, and no
workflow pipes a download into an interpreter. **Fuzzing** is met by the fast-check properties in
`packages/shell-protocol/src/fuzz.test.ts`, and **License** by `LICENSE`.
