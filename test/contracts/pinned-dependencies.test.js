import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { URL, fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// OpenSSF Scorecard's Pinned-Dependencies check (Security > Code scanning) flags every dependency a
// build fetches without pinning it to exact content. These checks keep the fixes from coming undone:
// images are pinned by digest, pip installs only hash-locked or local, repository code, and nothing
// downloaded is piped into an interpreter. The rules follow Scorecard's own (checks/raw/
// shell_download_validate.go), so a change that passes here does not bring an alert back.
const root = fileURLToPath(new URL('../../', import.meta.url))
const read = (path) => readFileSync(resolve(root, path), 'utf8')

const workflows = readdirSync(resolve(root, '.github/workflows')).filter((name) => /\.ya?ml$/.test(name))
const pythonProjects = [
  ...['identity-api', 'vendor-api', 'central-stub'].map((name) => ({ dir: `services/${name}`, service: true })),
  ...['py-auth', 'py-security'].map((name) => ({ dir: `packages/${name}`, service: false })),
]
const dockerfiles = pythonProjects.filter((project) => project.service).map((project) => `${project.dir}/Dockerfile`)

// Shell lines with their backslash continuations joined, as a shell reads them.
const shellLines = (text) => text.replace(/\\\r?\n\s*/g, ' ').split(/\r?\n/)
const pipInstalls = (text) =>
  shellLines(text)
    .map((line) => line.replace(/^\s*(?:-\s+)?(?:run:\s*)?(?:RUN\s+)?/, ''))
    .flatMap((line) => line.split(/\s*(?:&&|\|\||;)\s*/))
    .map((command) => command.trim())
    .filter((command) => /(?:^|[\s/"'])(?:pip3?|python3?(?:\.\d+)?["']?\s+-m\s+pip)["']?\s+install\b/.test(command))

// Scorecard's rule: pinned if --require-hashes; or an editable install of local paths with --no-deps;
// or only local wheel files. Anything else (a name, a requirements file, `.`) resolves from an index.
function isPinnedPipInstall(command) {
  const args = command.split(/\s+/)
  const at = args.indexOf('install')
  const rest = args.slice(at + 1)
  if (rest.includes('--require-hashes')) return true
  const editable = rest.includes('-e') || rest.includes('--editable')
  if (editable) {
    const sources = rest.filter((arg, i) => rest[i - 1] === '-e' || rest[i - 1] === '--editable')
    return rest.includes('--no-deps') && sources.every((source) => !/^(git|svn|hg|bzr)/.test(source.replace(/^["']/, '')))
  }
  const packages = rest.filter((arg, i) => !arg.startsWith('-') && !/^(--config-settings|-r|--requirement|-c)$/.test(rest[i - 1] ?? ''))
  return packages.length > 0 && packages.every((arg) => arg.endsWith('.whl'))
}

describe('pip installs are pinned (Scorecard: pipCommand)', () => {
  it('finds pip however it is called', () => {
    const found = (line) => pipInstalls(line).length
    expect(found('pip install ruff')).toBe(1)
    expect(found('pip3 install ruff')).toBe(1)
    expect(found('python -m pip install ruff')).toBe(1)
    expect(found('python3.12 -m pip install ruff')).toBe(1)
    expect(found('"$RUNNER_TEMP/venv/bin/pip" install ruff')).toBe(1)
    expect(found('"$RUNNER_TEMP/venv/bin/python" -m pip install ruff')).toBe(1)
    expect(found('RUN pip install --no-cache-dir ruff && rm -rf /tmp/x')).toBe(1)
    expect(found('pip check')).toBe(0)
    expect(found('pip wheel --no-deps .')).toBe(0)
  })

  it('knows a pinned install from an unpinned one, the way Scorecard does', () => {
    expect(isPinnedPipInstall('pip install --require-hashes --only-binary :all: -r requirements-dev.txt')).toBe(true)
    expect(isPinnedPipInstall('pip install --no-deps --no-build-isolation --config-settings editable_mode=compat -e "$path"')).toBe(true)
    expect(isPinnedPipInstall('pip install --no-cache-dir --no-index --no-deps /wheels/*.whl')).toBe(true)
    expect(isPinnedPipInstall('pip install -r requirements-shared.txt')).toBe(false)
    expect(isPinnedPipInstall("pip install -e '.[dev]'")).toBe(false)
    expect(isPinnedPipInstall('pip install --config-settings editable_mode=compat -e ../central-stub')).toBe(false)
    expect(isPinnedPipInstall('python -m pip install --dry-run --report r.json .')).toBe(false)
    expect(isPinnedPipInstall('pip install ruff')).toBe(false)
  })

  it.each([...workflows.map((name) => `.github/workflows/${name}`), ...dockerfiles])('%s', (path) => {
    for (const command of pipInstalls(read(path))) {
      expect(isPinnedPipInstall(command), `unpinned: ${command}`).toBe(true)
    }
  })
})

describe('nothing downloaded is run (Scorecard: downloadThenRun)', () => {
  const interpreter = /\|\s*(?:sudo\s+)?(?:sh|bash|dash|ksh|zsh|python[\d.]*|node|nodejs|perl|ruby|php)\b/
  it.each(workflows.map((name) => `.github/workflows/${name}`))('%s pipes no curl or wget into an interpreter', (path) => {
    for (const line of shellLines(read(path))) {
      if (/\b(curl|wget)\b/.test(line)) expect(line, `download piped into an interpreter: ${line.trim()}`).not.toMatch(interpreter)
    }
  })
})

describe('container images are pinned by digest (Scorecard: containerImage)', () => {
  it.each(dockerfiles)('%s', (path) => {
    const from = read(path).split(/\r?\n/).filter((line) => /^FROM\s/i.test(line))
    expect(from.length).toBeGreaterThan(0)
    for (const line of from) expect(line, line).toMatch(/^FROM\s+\S+@sha256:[0-9a-f]{64}(\s+AS\s+\S+)?\s*$/i)
  })
})

// The base image's setuid programs are the usual next step for whoever gets code running in a
// container. The step must come last: a package installed after it could bring one back.
describe('the final image has no setuid or setgid program', () => {
  it.each(dockerfiles)('%s', (path) => {
    const lines = shellLines(read(path)).filter((line) => /^[A-Z]+\s/.test(line))
    const final = lines.slice(lines.findLastIndex((line) => line.startsWith('FROM ')))
    const user = final.indexOf('USER app')
    expect(user).toBeGreaterThan(0)
    expect(final[user - 1]).toBe('RUN find / -xdev -type f -perm /6000 -exec chmod a-s {} +')
    expect(final.slice(user + 1).filter((line) => /^(USER|RUN|COPY|ADD)\s/.test(line))).toEqual([])
  })
})

// The services' containers and their compose twins move together: Dependabot updates docker-compose.yml
// only, and this test then asks for the same digest in the workflow.
describe('service containers in the workflows are the ones in docker-compose.yml', () => {
  const images = (text) => [...text.matchAll(/^\s+(?:-\s+)?image:\s*["']?([^\s"'#]+)/gm)].map(([, image]) => image)
  const compose = images(read('docker-compose.yml'))

  it.each(workflows.map((name) => `.github/workflows/${name}`))('%s', (path) => {
    for (const image of images(read(path))) {
      expect(image).toMatch(/@sha256:[0-9a-f]{64}$/)
      expect(compose, `${image} is not in docker-compose.yml`).toContain(image)
    }
  })

  it('services-ci still has both', () => {
    expect(images(read('.github/workflows/services-ci.yml')).map((image) => image.split(':')[0]).sort()).toEqual(['postgres', 'redis'])
  })
})

describe('npm installs come from a lockfile', () => {
  const tools = readdirSync(resolve(root, '.github/requirements'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `.github/requirements/${entry.name}`)

  it.each(workflows.map((name) => `.github/workflows/${name}`))('%s installs with npm ci only', (path) => {
    for (const line of shellLines(read(path)).filter((text) => !/^\s*#/.test(text))) {
      expect(line).not.toMatch(/\bnpm\s+(?:install|i|add|exec)\b|\bnpx\s+(?:--yes|-y)\b|\bnpx\s+\S+@\d|\bdriver install\b/)
    }
  })

  it.each(tools)('%s is locked, with hashes from the npm registry', (path) => {
    const manifest = JSON.parse(read(`${path}/package.json`))
    const lock = JSON.parse(read(`${path}/package-lock.json`))
    expect(lock.packages[''].devDependencies).toEqual(manifest.devDependencies)
    for (const version of Object.values(manifest.devDependencies)) expect(version).toMatch(/^\d+\.\d+\.\d+$/)
    for (const [name, entry] of Object.entries(lock.packages)) {
      // A bundled package is inside its parent's tarball, which has a hash of its own.
      if (name === '' || entry.inBundle) continue
      expect(entry.integrity, name).toMatch(/^sha512-/)
      expect(entry.resolved, name).toMatch(/^https:\/\/registry\.npmjs\.org\//)
    }
  })
})

describe('the Python locks (.github/scripts/lock-python.sh)', () => {
  const locks = pythonProjects.flatMap(({ dir, service }) => [`${dir}/requirements-dev.txt`, ...(service ? [`${dir}/requirements.txt`] : [])])
  const requirements = (text) => text.replace(/\\\r?\n\s*/g, ' ').split(/\r?\n/).filter((line) => line.trim() && !line.trim().startsWith('#'))

  it.each([...locks, '.github/requirements/pip-audit.txt'])('%s pins every package to one version with its hashes', (path) => {
    const text = read(path)
    expect(text).toMatch(/autogenerated by uv[\s\S]*bash \.github\/scripts\/lock-python\.sh/)
    const lines = requirements(text)
    expect(lines.length).toBeGreaterThan(0)
    for (const line of lines) {
      expect(line, `not an exact, hashed pin: ${line}`).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*(\[[^\]]+\])?==[^\s;]+(\s*;[^-]+)?(\s+--hash=sha256:[0-9a-f]{64})+\s*$/)
    }
  })

  it.each(locks)('%s holds no repository project (those install from their paths) and has the build backend', (path) => {
    const names = requirements(read(path)).map((line) => line.split(/[=[ ]/, 1)[0].toLowerCase())
    for (const own of ['shazlo-auth', 'shazlo-security', 'identity-api', 'vendor-api', 'central-stub']) expect(names).not.toContain(own)
    // CI and the images build the projects with --no-build-isolation, from this setuptools.
    expect(names).toContain('setuptools')
  })

  it.each(dockerfiles)("%s builds from its service's lock, which the build context includes", (path) => {
    const dir = path.replace(/\/Dockerfile$/, '')
    const dockerfile = read(path)
    expect(dockerfile).toContain(`COPY ${dir}/requirements.txt ./`)
    expect(dockerfile).toMatch(/pip wheel [^\n]*--require-hashes --only-binary :all: [^\n]*-r requirements\.txt/)
    expect(read(`${path}.dockerignore`).split(/\r?\n/)).toContain(`!${dir}/requirements.txt`)
  })

  it('services-ci installs each shared package the way requirements-shared.txt lists it', () => {
    const workflow = read('.github/workflows/services-ci.yml')
    const script = /sed -n '([^']+)' requirements-shared\.txt/.exec(workflow)?.[1]
    expect(script).toBe('s/^-e "\\(.*\\)" --config-settings editable_mode=compat$/\\1/p')
    for (const { dir } of pythonProjects) {
      const shared = resolve(root, dir, 'requirements-shared.txt')
      if (!existsSync(shared)) continue
      const lines = readFileSync(shared, 'utf8').split(/\r?\n/).filter((line) => line.trim() && !line.startsWith('#'))
      for (const line of lines) expect(line, dir).toMatch(/^-e ".+" --config-settings editable_mode=compat$/)
    }
  })
})
