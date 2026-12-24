import { readFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import { approveReview, rejectReview } from './support/admin'
import { fakeImageHost } from './support/photos'
import { fillProduct } from './support/product'
import { makeSeller, signIn } from './support/seller'

const SENT = 'Sent for review. We usually decide within 24 hours.'

test('@phone a product is sent back with a reason, fixed, resubmitted and approved', async ({ page, request }, testInfo) => {
  test.slow()
  const phone = testInfo.project.name === 'mobile'
  const seller = await makeSeller(request, 'product')
  await signIn(page, seller.email)
  await fakeImageHost(page, seller.email)

  await fillProduct(page, 'Bagru block kurta', phone)
  const address = page.url().split('?')[0]!
  await page.getByRole('button', { name: 'Send for review' }).click()
  await expect(page.getByText(SENT)).toBeInViewport()

  const reason = 'Say which fabric the lining is.'
  await rejectReview(request, seller.vendorId, 'product', reason)
  await page.goto(address)
  await expect(page.getByText(`“${reason}”`)).toBeInViewport()

  if (phone) {
    // A product opened again starts on Photos; "About the product" is the next screen.
    await page.getByRole('button', { name: 'Next', exact: true }).click()
  }
  await page.getByRole('textbox', { name: 'Material' }).fill('100% cotton, cotton voile lining')
  await expect(page.getByText(/^Saved · /).first()).toBeVisible()
  if (phone) {
    for (const name of ['Next', 'Next', 'Check and send'] as const) await page.getByRole('button', { name, exact: true }).click()
  }
  await page.getByRole('button', { name: 'Send for review again' }).click()
  await expect(page.getByText(SENT)).toBeInViewport()

  await approveReview(request, seller.vendorId, 'product')
  await page.goto(address)
  // Phones say it in the line under the title ("Name · Live"), laptops in a pill.
  await expect((phone ? page.getByText(/· Live( ·|$)/) : page.getByText('Live', { exact: true })).first()).toBeVisible()
})

test('@phone a bulk import with errors gives a report, and the fixed file makes drafts', async ({ page, request }, testInfo) => {
  test.slow()
  const seller = await makeSeller(request, 'import')
  await signIn(page, seller.email, '/products/import')

  const saved = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Download template' }).click()
  const template = await readFile((await (await saved).path())!, 'utf8')
  const columns = template.replace(/^\uFEFF/, '').split(/\r?\n/)[0]!.split(',')

  const row = (values: Record<string, string>) => columns.map((column) => `"${values[column.trim().replace(/"/g, '')] ?? ''}"`).join(',')
  const good = {
    product_name: 'Linen shirt',
    gender: 'Men',
    product_type: 'Shirts',
    main_colour: 'Beige',
    selling_price: '1899',
    sizes_stock: 'S:4, M:6',
    description: 'Washed linen with a camp collar.',
    material: '100% linen',
  }
  const csv = (rows: string[]) => ({ name: 'products.csv', mimeType: 'text/csv', buffer: Buffer.from([columns.join(','), ...rows].join('\n')) })
  const second = { ...good, product_name: 'Indigo dress', gender: 'Women', product_type: 'Dresses' }

  await page.getByLabel('Spreadsheet file').setInputFiles(csv([row(good), row({ ...second, selling_price: 'free', sizes_stock: '' })]))
  await expect(page.getByRole('heading', { name: '1 row needs fixing' })).toBeVisible()

  const report = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Download what to fix' }).click()
  const fixes = await report
  expect(fixes.suggestedFilename()).toBe('products-fixes.csv')
  const text = await readFile((await fixes.path())!, 'utf8')
  expect(text).toContain('Indigo dress')

  await page.getByRole('button', { name: 'Replace file' }).click()
  await page.getByLabel('Spreadsheet file').setInputFiles(csv([row(good), row(second)]))
  await expect(page.getByText('All 2 rows are ready')).toBeVisible()
  await page.getByRole('button', { name: 'Save 2 drafts' }).click()
  await expect(page.getByText('2 drafts saved')).toBeInViewport()

  await page.goto('/products')
  for (const name of [good.product_name, second.product_name]) {
    await expect(page.getByRole(testInfo.project.name === 'mobile' ? 'link' : 'row', { name: new RegExp(name) })).toBeVisible()
  }
})
