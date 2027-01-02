import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { URL, fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Dependabot's pip updater (dependabot-core) reads a requirements file twice.
// - The fetcher (shared_file_fetcher.rb) finds path dependencies with the first two patterns below,
//   then downloads setup.py or pyproject.toml from each path. The editable one reads everything
//   after `-e` up to a `[`, `#`, quote or `;` as the path.
// - The parser (requirement_parser.rb, content_for_helper) drops the lines that match the last two
//   and hands the rest to pip, which only has the files the fetcher downloaded.
// So a shared package's line must start with `-e`, or it is neither fetched nor dropped and pip fails
// with "not a valid editable requirement"; and its path must be quoted, or the option after it
// becomes part of the path. Either way the pip update job fails for every Python service.
const UNEDITABLE = /^['"]?(?:file:)?(\.[^[#'"\n;]*)/gm
const EDITABLE = /^-e\s+['"]?(?:file:)?([^[#'"\n;]*)/gm
const HIDDEN_FROM_PARSER = [/^['"]?\..*?(?=\[|#|'|"|$)/, /^-e\s+['"]?.*?(?=\[|#|'|"|$)/]
const root = fileURLToPath(new URL('../../', import.meta.url))

const detectedPaths = (content) =>
  [...content.matchAll(UNEDITABLE), ...content.matchAll(EDITABLE)]
    .map((match) => match[1].trim())
    .filter((path) => !path.includes('://') && !path.includes('git@'))

const requirementsOf = (content) =>
  content.split(/\r?\n/).filter((line) => line.trim() && !line.trim().startsWith('#'))

const seenByParser = (content) =>
  requirementsOf(content).filter((line) => !HIDDEN_FROM_PARSER.some((pattern) => pattern.test(line)))

const servicesWithSharedPackages = readdirSync(resolve(root, 'services'), { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(resolve(root, 'services', entry.name, 'requirements-shared.txt')))
  .map((entry) => entry.name)

describe('requirements-shared.txt', () => {
  it('exists for the services that use the shared packages', () => {
    expect(servicesWithSharedPackages).toEqual(expect.arrayContaining(['identity-api', 'vendor-api']))
  })

  describe.each(servicesWithSharedPackages)('services/%s', (service) => {
    const directory = resolve(root, 'services', service)
    const content = readFileSync(resolve(directory, 'requirements-shared.txt'), 'utf8')
    const requirementLines = requirementsOf(content)

    it('installs each shared package from its quoted path, in compat mode, with -e first', () => {
      expect(requirementLines.length).toBeGreaterThan(0)
      for (const line of requirementLines) {
        expect(line).toMatch(
          /^-e "\.\.\/\.\.\/packages\/py-[a-z]+(\[[a-z,]+\])?" --config-settings editable_mode=compat$/,
        )
      }
    })

    it('makes Dependabot fetch every shared package (a directory with a pyproject.toml)', () => {
      const paths = detectedPaths(content)
      expect(paths).toHaveLength(requirementLines.length)
      for (const path of paths) {
        expect(existsSync(resolve(directory, path, 'pyproject.toml')), `Dependabot would read "${path}" as a path`).toBe(true)
      }
    })

    it('leaves no path line for Dependabot to give pip', () => {
      expect(seenByParser(content)).toEqual([])
    })

    it('never lists a shared package in pyproject.toml, where an index could answer for it', () => {
      const pyproject = readFileSync(resolve(directory, 'pyproject.toml'), 'utf8')
      const dependencies = /\ndependencies\s*=\s*\[([\s\S]*?)\n\]/.exec(pyproject)?.[1] ?? ''
      const active = dependencies.split('\n').filter((line) => !line.trim().startsWith('#')).join('\n')
      expect(active).not.toMatch(/shazlo[-_](auth|security)/i)
    })
  })

  it('would catch both forms that broke Dependabot', () => {
    const optionAfterBarePath = '-e ../../packages/py-security --config-settings editable_mode=compat\n'
    expect(detectedPaths(optionAfterBarePath)).toEqual(['../../packages/py-security --config-settings editable_mode=compat'])

    const optionFirst = '--config-settings editable_mode=compat -e ../../packages/py-security\n'
    expect(detectedPaths(optionFirst)).toEqual([])
    expect(seenByParser(optionFirst)).toEqual([optionFirst.trim()])

    const quoted = '-e "../../packages/py-auth[fastapi]" --config-settings editable_mode=compat\n'
    expect(detectedPaths(quoted)).toEqual(['../../packages/py-auth'])
    expect(seenByParser(quoted)).toEqual([])
  })
})
