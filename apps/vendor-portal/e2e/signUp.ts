import { expect, type Page } from '@playwright/test'
import { putKeyboardAway } from './support'

/** One page of the application a new seller fills in, in order. */
export interface SignUpStep {
  title: string
  /** Picks the answers that ask for the most, so every field of the page can be seen. */
  most?: (page: Page) => Promise<void>
  /** Fills the page in, ready for Continue. */
  fill: (page: Page) => Promise<void>
}

const choice = (page: Page, question: string) => page.getByRole('group', { name: question }).getByRole('radio')

export const signUpSteps: SignUpStep[] = [
  {
    title: 'Your brand',
    fill: async (page) => {
      await page.getByRole('textbox', { name: 'Store name' }).fill('Neel Indigo House')
      await page.getByRole('group', { name: 'Who do you sell for?' }).getByRole('radio', { name: 'Both' }).check()
      await page.getByRole('textbox', { name: 'City or area you ship from' }).fill('Jaipur')
    },
  },
  {
    title: 'Contact',
    fill: async (page) => {
      await page.getByRole('textbox', { name: 'Your name' }).fill('Meera Joshi')
      await page.getByRole('textbox', { name: 'Mobile number' }).fill('98290 12345')
      await page.getByRole('textbox', { name: 'Email' }).fill('meera@neelindigo.in')
      await page.getByLabel('Choose a password', { exact: true }).fill('indigo-house-2026')
    },
  },
  {
    title: 'Delivery',
    most: async (page) => {
      await choice(page, 'Who delivers your orders?').last().check()
      await choice(page, 'Where do you deliver?').last().check()
      await page.getByRole('textbox', { name: 'City or PIN code' }).fill('Surat')
      await page.getByRole('button', { name: 'Add', exact: true }).click()
    },
    fill: async (page) => {
      await page.getByRole('radio', { name: /^Shazlo delivery service/ }).check()
      await page.getByRole('textbox', { name: 'House or shop number, building and street' }).fill('14 Bagru Road')
      await page.getByRole('textbox', { name: 'Area' }).fill('Sanganer')
      await page.getByRole('textbox', { name: 'City', exact: true }).fill('Jaipur')
      await page.getByRole('textbox', { name: 'PIN code' }).fill('302029')
    },
  },
  {
    title: 'Returns',
    most: async (page) => {
      await page.getByRole('radio', { name: '7 days', exact: true }).check()
    },
    fill: async (page) => {
      await page.getByRole('radio', { name: 'No returns' }).check()
    },
  },
  {
    title: 'Payment on delivery',
    fill: async (page) => {
      await page.getByRole('checkbox', { name: 'UPI on delivery' }).check()
    },
  },
  {
    title: 'Payouts',
    most: async (page) => {
      await page.getByRole('radio', { name: 'Bank account' }).check()
    },
    fill: async (page) => {
      await page.getByRole('radio', { name: 'UPI ID' }).check()
      await page.getByRole('textbox', { name: 'UPI ID' }).fill('meera@okhdfcbank')
    },
  },
  {
    title: 'Business details and commission',
    most: async (page) => {
      await choice(page, 'Is your business registered for GST?').first().check()
      await page.getByRole('radio', { name: 'Propose a rate' }).check()
    },
    fill: async (page) => {
      await page.getByRole('textbox', { name: 'Legal business name' }).fill('Meera Joshi')
      await choice(page, 'Is your business registered for GST?').last().check()
      await page.getByRole('radio', { name: 'Propose a rate' }).check()
      await page.getByRole('textbox', { name: 'Rate you propose, in %' }).fill('12')
      await putKeyboardAway(page)
      await page.getByRole('checkbox', { name: /I agree to the/ }).check()
      await page.getByRole('checkbox', { name: /never be higher than my price anywhere else/ }).check()
    },
  },
]

export const CHECK_ANSWERS = 'Check your answers'

/** Every page after the start page, by its heading. */
export const signUpPages = [...signUpSteps.map(({ title }) => title), CHECK_ANSWERS]

/** From the start page (/signup) to the page with this heading, filling in every page before it. */
export async function signUpTo(page: Page, title: string) {
  const on = (heading: string) => expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible()
  await page.getByRole('button', { name: 'Start' }).click()
  for (const step of signUpSteps) {
    await on(step.title)
    if (step.title === title) return
    await step.fill(page)
    await page.getByRole('button', { name: 'Continue' }).click()
  }
  await on(title)
}
