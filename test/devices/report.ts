import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, type TestInfo } from '@playwright/test'
import { describeIssues, type LayoutIssue } from './layout'

/**
 * Keeps the screen and what was measured, then fails on any issue. The pictures go to
 * test-results/screens/<device>/, named after the screen, so a person can leaf through a device.
 */
export async function report(testInfo: TestInfo, app: string, issues: LayoutIssue[], screen: Buffer): Promise<void> {
  const file = join(testInfo.project.outputDir, '../screens', testInfo.project.name, `${app}-${testInfo.title.replace(/[^a-z0-9]+/gi, '-')}.png`)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, screen)
  await testInfo.attach('screen', { body: screen, contentType: 'image/png' })
  await testInfo.attach('layout', { body: JSON.stringify(issues, null, 2), contentType: 'application/json' })
  expect(describeIssues(issues)).toEqual([])
}
