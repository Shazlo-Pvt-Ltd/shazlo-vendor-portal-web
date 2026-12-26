import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { URL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// secret-scan.yml's options decide what gitleaks can see. .github/scripts/check-gitleaks-allowlist.sh
// proves what they do; these checks keep the workflow using them.
const workflow = readFileSync(new URL('../../.github/workflows/secret-scan.yml', import.meta.url), 'utf8')
const scans = workflow
  .replace(/\\\r?\n\s*/g, ' ')
  .split(/\r?\n/)
  .filter((line) => /gitleaks" (?:git|dir) /.test(line))

describe('secret-scan.yml', () => {
  it('scans the commits and the files, and takes no inline comment as permission', () => {
    expect(scans.map((line) => /gitleaks" (git|dir) /.exec(line)[1]).sort()).toEqual(['dir', 'git'])
    for (const scan of scans) {
      expect(scan).toContain('--config .gitleaks.toml')
      expect(scan).toContain('--ignore-gitleaks-allow')
    }
  })

  it('scans what merge commits change and what git takes for binary', () => {
    expect(workflow).toContain('echo "log-opts=--diff-merges=remerge --text $range${paths:+ $paths}" >> "$GITHUB_OUTPUT"')
    expect(scans.join('\n')).toContain('--log-opts="$LOG_OPTS"')
  })

  it('scans the text files gitleaks skips by name, and fails when git does', () => {
    const step = workflow.slice(workflow.indexOf("- name: Scan the commits' SVG"))
    expect(step).toContain('shell: bash')
    expect(step).toContain(`git log --patch --text --diff-merges=remerge "$RANGE" -- \\\n            ':(icase)*.svg' ':(icase)*.pdf' ':(icase)*.gltf' ':(icase)*.bin' |\n            "$RUNNER_TEMP/gitleaks" stdin`)
  })
})

// The step that chooses the commits, run as CI runs it. Bash on Windows may be another system's.
describe.skipIf(process.platform === 'win32')('the "Choose the commits to scan" step', () => {
  const step = /- name: Choose the commits to scan\n[\s\S]*?\n {8}run: \|\n((?: {10}.*\n|\n)+)/.exec(workflow)[1].replace(/^ {10}/gm, '')
  let repo
  let commits

  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' }).trim()
  const commit = (parents) => git('commit-tree', git('write-tree'), ...parents.flatMap((parent) => ['-p', parent]), '-m', `commit ${parents.length}`)

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'secret-scan-'))
    git('init', '--quiet')
    const base = commit([])
    const one = commit([base])
    const two = commit([one])
    commits = { base, two, merge: commit([one, two]), octopus: commit([base, one, two]) }
  })
  afterAll(() => rmSync(repo, { recursive: true, force: true }))

  const run = (env) => {
    const output = join(repo, 'output')
    writeFileSync(output, '')
    const { status, stdout } = spawnSync('bash', ['-e', '-c', step], { cwd: repo, encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, ...env } })
    return { status, stdout, output: readFileSync(output, 'utf8') }
  }

  it('reads a pull request and a push in full', () => {
    const { base, merge } = commits
    const options = `range=${base}..${merge}\nlog-opts=--diff-merges=remerge --text ${base}..${merge}\n`
    expect(run({ EVENT: 'pull_request', PR_BASE: base, PR_HEAD: merge })).toMatchObject({ status: 0, output: options })
    expect(run({ EVENT: 'push', PUSH_BEFORE: base, PUSH_AFTER: merge })).toMatchObject({ status: 0, output: options })
  })

  it('leaves the two old binaries out of whole-history scans only', () => {
    const { merge } = commits
    const rest = '--full-history -- . :(exclude)app/public/shopping-bag.glb :(exclude)app/public/app-release.apk'
    expect(run({ EVENT: 'schedule' }).output).toBe(`range=--all\nlog-opts=--diff-merges=remerge --text --all ${rest}\n`)
    expect(run({ EVENT: 'push', PUSH_BEFORE: '0'.repeat(40), PUSH_AFTER: merge }).output).toBe(`range=${merge}\nlog-opts=--diff-merges=remerge --text ${merge} ${rest}\n`)
  })

  it('refuses a merge of more than two parents, which git cannot show', () => {
    const { base, octopus } = commits
    const { status, stdout, output } = run({ EVENT: 'pull_request', PR_BASE: base, PR_HEAD: octopus })
    expect(status).toBe(1)
    expect(stdout).toContain(`::error::cannot scan a merge with more than two parents: ${octopus}`)
    expect(output).toBe('')
  })
})
