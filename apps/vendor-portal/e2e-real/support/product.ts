import { expect, type Page } from '@playwright/test'
import { file } from './photos'

/** Phones show one section per screen; "Next" moves on. On a laptop everything is on one page. */
async function next(page: Page, phone: boolean) {
  if (phone) await page.getByRole('button', { name: /^(Next|Check and send)$/ }).click()
}

/** Fills everything a product needs before review, through the editor. */
export async function fillProduct(page: Page, title: string, phone: boolean): Promise<void> {
  await page.goto('/products/new')
  await page.getByRole('textbox', { name: 'Name' }).fill(title)
  await expect(page).not.toHaveURL(/\/products\/new$/)
  await page.getByLabel('Product photo files').setInputFiles(['front', 'back', 'detail', 'worn'].map((n) => file(`${n}.png`)))
  await page.getByLabel('Try-on photo files').setInputFiles([1, 2, 3, 4, 5].map((n) => file(`t${n}.png`)))
  await expect(page.getByText('9 of 9 added')).toBeVisible()
  await next(page, phone)
  await page.getByRole('group', { name: 'Gender' }).getByText('Women', { exact: true }).click()
  await page.getByRole('group', { name: 'Product type' }).getByText('Kurtas', { exact: true }).click()
  await page.getByRole('combobox', { name: 'Main colour' }).fill('Indigo')
  await page.getByRole('combobox', { name: 'Main colour' }).press('Tab')
  await page.getByRole('textbox', { name: 'Material' }).fill('100% cotton')
  await page.getByRole('textbox', { name: 'Description' }).fill('Hand block printed in Bagru. Machine wash cold.')
  await next(page, phone)
  await page.getByRole('group', { name: 'Sizes', exact: true }).getByText('M', { exact: true }).click()
  await page.getByRole('textbox', { name: 'Stock for M' }).fill('4')
  await next(page, phone)
  await page.getByRole('textbox', { name: 'Selling price' }).fill('1499')
  await next(page, phone)
  await expect(page.getByText(/^Saved · /).first()).toBeVisible()
}
