import { readFileSync } from 'node:fs'
import { URL } from 'node:url'
import { describe, expect, it } from 'vitest'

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

  it('scans what merge commits change', () => {
    expect(workflow).toContain('echo "log-opts=--diff-merges=remerge $range" >> "$GITHUB_OUTPUT"')
    expect(scans.join('\n')).toContain('--log-opts="$LOG_OPTS"')
  })
})
