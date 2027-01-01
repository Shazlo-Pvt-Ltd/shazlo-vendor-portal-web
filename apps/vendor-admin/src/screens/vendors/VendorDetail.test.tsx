import { VENDOR_IDS, PRODUCT_IDS, brandReviewId, productReviewId } from '@shazlo/mock-vendor-api'
import { act, screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { renderModule } from '../../test/render'
import { server } from '../../test/server'
import { isSecondary, isSemibold } from '../../test/style'

type User = ReturnType<typeof renderModule>['user']

const OWN_WORK = 'I checked that the Instagram or website shows their own work'

// The first screen in a file compiles on demand; give it room on a busy machine.
async function heading(name: string) {
  return screen.findByRole('heading', { level: 1, name }, { timeout: 10_000 })
}

// The title row: the h1 and the status pill beside it.
function header() {
  return screen.getByRole('heading', { level: 1 }).parentElement!
}

async function openTab(user: User, name: RegExp) {
  await user.click(screen.getByRole('tab', { name }))
}

describe('A-09 Vendor detail', { timeout: 40_000 }, () => {
  it('shows an application with its checks and approval settings, and names itself to the shell', async () => {
    const { shell } = renderModule({ route: `/vendors/${VENDOR_IDS.rann}` })
    await heading('Rann Weaves')
    expect(within(header()).getByText('Applied')).toBeInTheDocument()
    const subtitle = screen.getByText(/Applied 2 days ago · Bhuj, Gujarat ·/)
    const site = within(subtitle).getByRole('link', { name: 'instagram.com/rannweaves (opens in a new tab)' })
    expect(site).toHaveAttribute('href', 'https://instagram.com/rannweaves')
    expect(site).toHaveAttribute('target', '_blank')
    expect(screen.getByRole('link', { name: 'All vendors' })).toHaveAttribute('href', '/vendors')
    await waitFor(() => expect(shell.titles()).toContainEqual({ path: `/vendors/${VENDOR_IDS.rann}`, title: 'Rann Weaves' }))

    const app = screen.getByRole('region', { name: 'Application' })
    expect(within(app).getByText('Aarti Chauhan')).toBeInTheDocument()
    expect(within(app).getByText('aarti@rannweaves.in')).toBeInTheDocument()
    expect(within(app).getByText('Verified')).toBeInTheDocument()
    expect(within(app).getByText('Women and men')).toBeInTheDocument()

    const checks = screen.getByRole('region', { name: 'Automatic checks' })
    expect(within(checks).getByText('All passed')).toBeInTheDocument()
    expect(within(checks).getByText('GST number format')).toBeInTheDocument()

    const approval = screen.getByRole('region', { name: 'Approval settings' })
    expect(within(approval).getByRole('textbox', { name: 'Commission' })).toHaveValue('')
    const email = within(approval).getByRole('textbox', { name: 'Owner login email' })
    expect(email).toHaveValue('aarti@rannweaves.in')
    expect(email).toHaveAttribute('readonly')
    expect(within(approval).getByRole('checkbox', { name: OWN_WORK })).not.toBeChecked()
    expect(screen.getByRole('button', { name: 'Ask for more info' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reject' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Approve vendor' })).toBeDisabled()
    expect(screen.getByText('Enter the commission below to approve.')).toBeInTheDocument()
  })

  it('links an Instagram handle given at sign-up to the profile, not to a host named after it', async () => {
    const { db } = renderModule({ route: `/vendors/${VENDOR_IDS.rann}` })
    db.vendors.find((v) => v.id === VENDOR_IDS.rann)!.application.instagram_or_website = '@rannweaves'
    await heading('Rann Weaves')
    const subtitle = screen.getByText(/Applied 2 days ago · Bhuj, Gujarat ·/)
    expect(within(subtitle).getByRole('link', { name: '@rannweaves (opens in a new tab)' })).toHaveAttribute('href', 'https://www.instagram.com/rannweaves')
    const app = screen.getByRole('region', { name: 'Application' })
    expect(within(app).getByRole('link', { name: '@rannweaves (opens in a new tab)' })).toHaveAttribute('href', 'https://www.instagram.com/rannweaves')
  })

  it('shows an answer that is no https address as plain text, never as a link', async () => {
    const { db } = renderModule({ route: `/vendors/${VENDOR_IDS.rann}` })
    db.vendors.find((v) => v.id === VENDOR_IDS.rann)!.application.instagram_or_website = 'javascript:alert(1)'
    await heading('Rann Weaves')
    const subtitle = screen.getByText(/Applied 2 days ago · Bhuj, Gujarat ·/)
    expect(within(subtitle).queryByRole('link')).toBeNull()
    // It still wraps anywhere, as the link did, so a long one cannot push a phone's page sideways.
    expect(getComputedStyle(within(subtitle).getByText('javascript:alert(1)')).overflowWrap).toBe('anywhere')
    const app = screen.getByRole('region', { name: 'Application' })
    expect(within(app).getByText('javascript:alert(1)')).toBeInTheDocument()
    expect(document.querySelector('a[href^="javascript"], a[href*="alert"]')).toBeNull()
  })

  it('shows everything the brand gave at sign-up: Shazlo delivery and a bank account', async () => {
    renderModule({ route: `/vendors/${VENDOR_IDS.kalki}` })
    await heading('Kalki Studio')
    const app = screen.getByRole('region', { name: 'Application' })
    const value = (term: string) => within(app).getByText(term, { selector: 'dt' }).nextElementSibling as HTMLElement
    for (const name of ['Brand', 'Contact', 'Delivery', 'Returns', 'Payment on delivery', 'Payouts', 'Business details and commission']) {
      expect(within(app).getByRole('heading', { level: 3, name })).toBeInTheDocument()
    }
    expect(value('Sells')).toHaveTextContent('Women')
    expect(value('Ships from')).toHaveTextContent('Ahmedabad, Gujarat')
    expect(within(value('Instagram or website')).getByRole('link', { name: 'instagram.com/kalkistudio (opens in a new tab)' })).toHaveAttribute('href', 'https://instagram.com/kalkistudio')
    expect(value('Name')).toHaveTextContent('Kiran Shah')
    expect(value('Mobile')).toHaveTextContent(/^\+91 /)
    expect(value('Email')).toHaveTextContent('kiran@kalkistudio.in')
    expect(value('Who delivers')).toHaveTextContent('Shazlo delivery service, picked up from them')
    expect(value('Pickup address')).toHaveTextContent('14 Pol Road, near Manek Chowk, Khadia, Ahmedabad 380001')
    expect(value('Return window')).toHaveTextContent('7 days')
    expect(value('Conditions')).toHaveTextContent('Unworn with tags')
    expect(value('Refund time')).toHaveTextContent('5 working days after pickup')
    expect(value('Takes')).toHaveTextContent('Cash and UPI')
    expect(value('Paid to')).toHaveTextContent('Bank account')
    expect(value('Account')).toHaveTextContent('HDFC Bank · •••• 4821')
    expect(value('IFSC')).toHaveTextContent('HDFC0000146')
    expect(value('Account holder')).toHaveTextContent('Kalki Studio LLP')
    expect(value('Legal business name')).toHaveTextContent('Kalki Studio LLP')
    expect(value('GST number')).toHaveTextContent('24AAQFK3912M1Z6')
    expect(value('Proposed commission')).toHaveTextContent('None. They will agree a rate with our team.')
    expect(value('Seller terms')).toHaveTextContent('Agreed')
    expect(value('Price rule')).toHaveTextContent('Their price on Shazlo will never be higher than anywhere else.')
    // No full account number anywhere on the page.
    expect(document.body.textContent).not.toMatch(/\d{9,}/)
    // Price range, about and product categories are no longer asked.
    expect(within(app).queryByText('Typical price range')).not.toBeInTheDocument()
    expect(within(app).queryByText('About', { selector: 'dt' })).not.toBeInTheDocument()
  })

  it('sets the page in a hierarchy: semibold titles, labels and names, regular supporting text, an icon per part', async () => {
    renderModule({ route: `/vendors/${VENDOR_IDS.kaaya}` })
    await heading('Kaaya Ethnic')
    const app = screen.getByRole('region', { name: 'Application' })
    const checks = screen.getByRole('region', { name: 'Automatic checks' })
    const approval = screen.getByRole('region', { name: 'Approval settings' })
    // Each card and each topic of the application has a small decorative icon before its title.
    for (const region of [app, checks, approval]) {
      expect(within(region).getAllByRole('heading')[0]!.querySelector('[data-title-icon] svg[aria-hidden="true"]')).not.toBeNull()
    }
    for (const topic of within(app).getAllByRole('heading', { level: 3 })) {
      expect(topic.querySelector('[data-title-icon] svg[aria-hidden="true"]')).not.toBeNull()
    }
    // Labels in semibold, their answers in regular ink.
    const sells = within(app).getByText('Sells', { selector: 'dt' })
    expect(isSemibold(sells)).toBe(true)
    expect(isSemibold(sells.nextElementSibling!)).toBe(false)
    // Each check's name in semibold over its note in the secondary ink.
    const name = within(checks).getByText('No other vendor uses this email or phone')
    expect(isSemibold(name)).toBe(true)
    expect(isSecondary(within(checks).getByText('Checked against 14 vendors'))).toBe(true)
  })

  it('draws its tabs as pressable, in semibold', async () => {
    renderModule({ route: `/vendors/${VENDOR_IDS.kalki}` })
    await heading('Kalki Studio')
    const tabs = within(screen.getByRole('tablist', { name: 'Vendor details' })).getAllByRole('tab')
    expect(tabs.map((t) => t.textContent)).toEqual(['Application', 'Products 4', 'Brand page', expect.stringMatching(/^Activity \d+$/)])
    for (const tab of tabs) {
      expect(getComputedStyle(tab).cursor).toBe('pointer')
      expect(isSemibold(tab)).toBe(true)
    }
  })

  it('shows own delivery, a UPI payout and a proposed rate', async () => {
    renderModule({ route: `/vendors/${VENDOR_IDS.nila}` })
    await heading('Nila Handloom')
    const app = screen.getByRole('region', { name: 'Application' })
    const value = (term: string) => within(app).getByText(term, { selector: 'dt' }).nextElementSibling as HTMLElement
    expect(value('Who delivers')).toHaveTextContent('They deliver themselves')
    const areas = value('Areas they deliver to')
    for (const place of ['Bengaluru', 'Mysuru', 'Hubballi', '560001']) expect(within(areas).getByText(place)).toBeInTheDocument()
    expect(value('Delivery time')).toHaveTextContent('2–3 days')
    expect(value('Return window')).toHaveTextContent('14 days')
    expect(value('Conditions')).toHaveTextContent('Any reason')
    expect(value('Refund time')).toHaveTextContent('7 working days after pickup')
    expect(value('Takes')).toHaveTextContent('UPI only')
    expect(value('Paid to')).toHaveTextContent('UPI ID')
    expect(value('UPI ID')).toHaveTextContent('nila••••@okaxis')
    expect(value('Proposed commission')).toHaveTextContent('10%')
  })

  it('says what a brand did not give, and keeps no returns plain', async () => {
    renderModule({ route: `/vendors/${VENDOR_IDS.kutch}` })
    await heading('Kutch Kala')
    const app = screen.getByRole('region', { name: 'Application' })
    const value = (term: string) => within(app).getByText(term, { selector: 'dt' }).nextElementSibling as HTMLElement
    expect(value('Legal business name')).toHaveTextContent('Not given')
    expect(value('GST number')).toHaveTextContent('Not given')
    expect(value('Areas they deliver to')).toHaveTextContent('All of India')
    expect(value('Return window')).toHaveTextContent('No returns')
    expect(within(app).queryByText('Conditions', { selector: 'dt' })).not.toBeInTheDocument()
    const checks = screen.getByRole('region', { name: 'Automatic checks' })
    expect(within(checks).queryByText('GST number format')).not.toBeInTheDocument()
  })

  it('flags a GST number in the wrong format', async () => {
    renderModule({ route: `/vendors/${VENDOR_IDS.quick}` })
    await heading('QuickFashion Hub')
    const checks = screen.getByRole('region', { name: 'Automatic checks' })
    const gst = within(checks).getByText('GST number format').closest('li')!
    expect(gst).toHaveAttribute('data-state', 'fail')
    expect(within(gst).getByText('07AAACQ123 is not a GST number. It should be 15 characters, like 24AAQFK3912M1Z6.')).toBeInTheDocument()
  })

  it('says when a brand gave no Instagram or website', async () => {
    renderModule({ route: `/vendors/${VENDOR_IDS.saanjh}` })
    await heading('Saanjh Label')
    const app = screen.getByRole('region', { name: 'Application' })
    expect(within(app).getByText('Instagram or website', { selector: 'dt' }).nextElementSibling).toHaveTextContent('Not given')
  })

  it('approves an application with a commission of 12% once the agreement is ticked', async () => {
    const { user, db, shell } = renderModule({ route: `/vendors/${VENDOR_IDS.rann}` })
    await heading('Rann Weaves')
    expect(screen.getByText('Approving emails the owner that the account is approved, with a link to sign in.')).toBeInTheDocument()
    const commission = screen.getByRole('textbox', { name: 'Commission' })
    await user.type(commission, '12')
    await user.click(screen.getByRole('checkbox', { name: 'Vendor agreement signed (offline)' }))
    await user.click(screen.getByRole('checkbox', { name: OWN_WORK }))
    const approve = screen.getByRole('button', { name: 'Approve vendor' })
    await waitFor(() => expect(approve).toBeEnabled())
    await user.click(approve)

    expect(await screen.findByText('Approved Rann Weaves. Aarti Chauhan has been emailed that the account is approved.')).toBeInTheDocument()
    const rann = db.vendors.find((v) => v.id === VENDOR_IDS.rann)!
    expect(rann.status).toBe('approved')
    expect(rann.commission.agreed_bps).toBe(1200)
    expect(rann.history[0]).toMatchObject({ event: 'invited', by: 'Priya Mehta' })
    expect(shell.toasts()).toContainEqual({ level: 'success', message: 'Approved Rann Weaves' })
    await waitFor(() => expect(within(header()).getByText('Approved')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Suspend' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Approve vendor' })).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Approval settings' })).not.toBeInTheDocument()
    // The real approval sends no invite: the owner chose their password when they applied.
    await openTab(user, /^Activity/)
    expect(within(await screen.findByRole('list', { name: 'Activity, newest first' })).getByText('Approved')).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/\binvit/i)
  })

  it('shows the login email as text that cannot be edited, and sends none', async () => {
    let sent: unknown
    server.use(
      http.post('*/v1/admin/vendors/:id/approve', async ({ request }) => {
        sent = await request.clone().json()
        return undefined
      }),
    )
    const { user } = renderModule({ route: `/vendors/${VENDOR_IDS.rann}` })
    await heading('Rann Weaves')
    const email = screen.getByRole('textbox', { name: 'Owner login email' })
    await user.type(email, 'x')
    expect(email).toHaveValue('aarti@rannweaves.in')
    await user.type(screen.getByRole('textbox', { name: 'Commission' }), '12')
    await user.click(screen.getByRole('checkbox', { name: 'Vendor agreement signed (offline)' }))
    await user.click(screen.getByRole('checkbox', { name: OWN_WORK }))
    const approve = screen.getByRole('button', { name: 'Approve vendor' })
    await waitFor(() => expect(approve).toBeEnabled())
    await user.click(approve)
    await waitFor(() => expect(sent).toEqual({ commission_bps: 1200, agreement_ref: 'signed_offline', own_work_confirmed: true, expected_status: 'pending' }))
  })

  it('keeps Approve disabled until the own-work check is ticked, and says why', async () => {
    const { user, db } = renderModule({ route: `/vendors/${VENDOR_IDS.rann}` })
    await heading('Rann Weaves')
    await user.type(screen.getByRole('textbox', { name: 'Commission' }), '12')
    await user.click(screen.getByRole('checkbox', { name: 'Vendor agreement signed (offline)' }))
    const approve = screen.getByRole('button', { name: 'Approve vendor' })
    expect(approve).toBeDisabled()
    expect(approve).toHaveAccessibleDescription('Tick “I checked that the Instagram or website shows their own work” below to approve.')
    const tick = screen.getByRole('checkbox', { name: OWN_WORK })
    await user.click(tick)
    await waitFor(() => expect(approve).toBeEnabled())
    await user.click(tick)
    await waitFor(() => expect(approve).toBeDisabled())
    expect(db.vendors.find((v) => v.id === VENDOR_IDS.rann)!.status).toBe('applied')
  })

  it('does not ask for the own-work check of an application without a link', async () => {
    const { user, db } = renderModule({ route: `/vendors/${VENDOR_IDS.saanjh}` })
    await heading('Saanjh Label')
    expect(screen.queryByRole('checkbox', { name: OWN_WORK })).not.toBeInTheDocument()
    await user.click(screen.getByRole('checkbox', { name: 'Vendor agreement signed (offline)' }))
    const approve = screen.getByRole('button', { name: 'Approve vendor' })
    await waitFor(() => expect(approve).toBeEnabled())
    await user.click(approve)
    await waitFor(() => expect(db.vendors.find((v) => v.id === VENDOR_IDS.saanjh)!.status).toBe('approved'))
  })

  it('asks for the own-work check when a link was added after the page was read', async () => {
    const { user, db } = renderModule({ route: `/vendors/${VENDOR_IDS.saanjh}` })
    await heading('Saanjh Label')
    db.vendors.find((v) => v.id === VENDOR_IDS.saanjh)!.application.instagram_or_website = '@saanjhlabel'
    await user.click(screen.getByRole('checkbox', { name: 'Vendor agreement signed (offline)' }))
    const approve = screen.getByRole('button', { name: 'Approve vendor' })
    await waitFor(() => expect(approve).toBeEnabled())
    await user.click(approve)
    expect(await screen.findByRole('checkbox', { name: OWN_WORK })).toBeInTheDocument()
    expect(screen.getByText('Confirm that the Instagram or website shows their own work.')).toBeInTheDocument()
    expect(db.vendors.find((v) => v.id === VENDOR_IDS.saanjh)!.status).toBe('applied')
  })

  it('keeps Approve disabled until the settings are valid, and explains why', async () => {
    const { user, db } = renderModule({ route: `/vendors/${VENDOR_IDS.saanjh}` })
    await heading('Saanjh Label')
    const approve = screen.getByRole('button', { name: 'Approve vendor' })
    expect(approve).toBeDisabled()
    expect(approve).toHaveAccessibleDescription('Tick “Vendor agreement signed” below to approve.')

    const commission = screen.getByRole('textbox', { name: 'Commission' })
    await user.clear(commission)
    await user.type(commission, '50')
    expect(await screen.findByText('Enter a commission from 0% to 40%, with up to 2 decimals.')).toBeInTheDocument()
    expect(commission).toHaveAccessibleDescription('Enter a commission from 0% to 40%, with up to 2 decimals.')
    await user.click(screen.getByRole('checkbox', { name: 'Vendor agreement signed (offline)' }))
    expect(approve).toBeDisabled()
    expect(approve).toHaveAccessibleDescription('Fix the approval settings below to approve.')

    await user.clear(commission)
    await user.type(commission, '40')
    await waitFor(() => expect(approve).toBeEnabled())
    await user.click(screen.getByRole('checkbox', { name: 'Vendor agreement signed (offline)' }))
    await waitFor(() => expect(approve).toBeDisabled())
    expect(db.vendors.find((v) => v.id === VENDOR_IDS.saanjh)!.status).toBe('applied')
  })

  it('puts field errors from the API on the matching fields', async () => {
    server.use(
      http.post('*/v1/admin/vendors/:id/approve', () =>
        HttpResponse.json({ error: { code: 'validation_error', message: 'Request validation failed', request_id: 'r', details: [{ loc: ['body', 'commission_bps'], msg: 'Commission for this category is capped at 20%.', type: 'value_error' }] } }, { status: 422 }),
      ),
    )
    const { user } = renderModule({ route: `/vendors/${VENDOR_IDS.rann}` })
    await heading('Rann Weaves')
    const commission = screen.getByRole('textbox', { name: 'Commission' })
    await user.type(commission, '30')
    await user.click(screen.getByRole('checkbox', { name: 'Vendor agreement signed (offline)' }))
    await user.click(screen.getByRole('checkbox', { name: OWN_WORK }))
    await user.click(screen.getByRole('button', { name: 'Approve vendor' }))
    expect(await screen.findByText('Commission for this category is capped at 20%.')).toBeInTheDocument()
    await waitFor(() => expect(commission).toHaveFocus())
  })

  it('shows a 409 from the API in an error banner', async () => {
    server.use(http.post('*/v1/admin/vendors/:id/approve', () => HttpResponse.json({ error: { code: 'invalid_status_transition', message: 'Only applications can be approved.', request_id: 'r' } }, { status: 409 })))
    const { user } = renderModule({ route: `/vendors/${VENDOR_IDS.saanjh}` })
    await heading('Saanjh Label')
    await user.click(screen.getByRole('checkbox', { name: 'Vendor agreement signed (offline)' }))
    await user.click(screen.getByRole('button', { name: 'Approve vendor' }))
    const alert = await screen.findByRole('alert')
    expect(within(alert).getByText('This vendor’s status changed. Reload and try again.')).toBeInTheDocument()
  })

  it('says when the owner has not proved the email, and why the approval was refused', async () => {
    const { db, user } = renderModule({ route: `/vendors/${VENDOR_IDS.rann}` })
    db.vendors.find((v) => v.id === VENDOR_IDS.rann)!.email_verified = false
    await heading('Rann Weaves')
    const app = screen.getByRole('region', { name: 'Application' })
    expect(within(app).getByText('Not verified yet')).toBeInTheDocument()
    expect(within(app).queryByText('Verified')).toBeNull()

    await user.type(screen.getByRole('textbox', { name: 'Commission' }), '12')
    await user.click(screen.getByRole('checkbox', { name: 'Vendor agreement signed (offline)' }))
    await user.click(screen.getByRole('checkbox', { name: OWN_WORK }))
    await user.click(screen.getByRole('button', { name: 'Approve vendor' }))
    const alert = await screen.findByRole('alert')
    expect(within(alert).getByText('The owner has not verified their email yet. You can approve them once they have.')).toBeInTheDocument()
    expect(within(header()).getByText('Applied')).toBeInTheDocument()
  })

  it('asks the applicant for more information', async () => {
    const { user, db, shell } = renderModule({ route: `/vendors/${VENDOR_IDS.rann}` })
    await heading('Rann Weaves')
    await user.click(screen.getByRole('button', { name: 'Ask for more info' }))
    const dialog = await screen.findByRole('dialog', { name: 'Ask Rann Weaves for more information' })
    expect(within(dialog).getByText('The applicant gets this by email and their application stays open.')).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Send question' }))
    expect(await within(dialog).findByText('Write at least 10 characters.')).toBeInTheDocument()
    await user.type(within(dialog).getByRole('textbox', { name: 'What do you need to know?' }), 'Do you weave the wool shawls yourselves?')
    await user.click(within(dialog).getByRole('button', { name: 'Send question' }))

    expect(await screen.findByText('Asked Rann Weaves for more information. Aarti Chauhan gets your question by email.')).toBeInTheDocument()
    const rann = db.vendors.find((v) => v.id === VENDOR_IDS.rann)!
    expect(rann.status).toBe('under_review')
    expect(rann.history[0]).toMatchObject({ event: 'info_requested', note: 'Do you weave the wool shawls yourselves?' })
    expect(shell.toasts()).toContainEqual({ level: 'success', message: 'Asked Rann Weaves for more information' })
    await waitFor(() => expect(within(header()).getByText('More info asked')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Approve vendor' })).toBeInTheDocument()
  })

  it('rejects an application with a reason', async () => {
    const { user, db, shell } = renderModule({ route: `/vendors/${VENDOR_IDS.rann}` })
    await heading('Rann Weaves')
    await user.click(screen.getByRole('button', { name: 'Reject' }))
    const dialog = await screen.findByRole('dialog', { name: 'Reject Rann Weaves?' })
    expect(within(dialog).getByText('The applicant sees this reason.')).toBeInTheDocument()
    await user.type(within(dialog).getByRole('textbox', { name: 'Reason for rejecting' }), 'We are not taking shawls this season.')
    await user.click(within(dialog).getByRole('button', { name: 'Reject application' }))

    expect(await screen.findByText('Rejected Rann Weaves. Aarti Chauhan has been emailed your reason.')).toBeInTheDocument()
    expect(db.vendors.find((v) => v.id === VENDOR_IDS.rann)!.status).toBe('rejected')
    expect(shell.toasts()).toContainEqual({ level: 'success', message: 'Rejected Rann Weaves' })
    await waitFor(() => expect(within(header()).getByText('Rejected')).toBeInTheDocument())
    expect(screen.queryByRole('button', { name: 'Approve vendor' })).not.toBeInTheDocument()
    expect(screen.getByText('“We are not taking shawls this season.”')).toBeInTheDocument()
  })

  it('highlights a failing automatic check', async () => {
    const { db } = renderModule({ route: `/vendors/${VENDOR_IDS.kaaya}` })
    db.vendors.find((v) => v.id === VENDOR_IDS.kalki)!.phone = db.vendors.find((v) => v.id === VENDOR_IDS.kaaya)!.phone
    await heading('Kaaya Ethnic')
    const checks = screen.getByRole('region', { name: 'Automatic checks' })
    expect(within(checks).getByText('1 needs a look')).toBeInTheDocument()
    const failing = within(checks).getByText('No other vendor uses this email or phone').closest('li')!
    expect(failing).toHaveAttribute('data-state', 'fail')
    expect(within(failing).getByText('Needs a look:')).toBeInTheDocument()
    expect(within(failing).getByText('Another vendor uses this email or phone.')).toBeInTheDocument()
  })

  it('lists an approved vendor’s products and suspends them', async () => {
    const { user, db, shell, router } = renderModule({ route: `/vendors/${VENDOR_IDS.kalki}` })
    // One of the four is live, so it has nothing to review.
    db.products.find((p) => p.id === PRODUCT_IDS.handloom)!.status = 'approved'
    await heading('Kalki Studio')
    expect(screen.queryByRole('region', { name: 'Approval settings' })).not.toBeInTheDocument()
    await openTab(user, /^Products 4/)
    expect(new URLSearchParams(router.state.location.search).get('tab')).toBe('products')
    const list = screen.getByRole('list', { name: 'Products from this vendor' })
    expect(within(list).getAllByRole('listitem')).toHaveLength(4)
    // Its review page is keyed by the review's id, found in the queue.
    const ajrakh = await within(list).findByRole('link', { name: /Ajrakh Block-Print Kurta/ })
    expect(ajrakh).toHaveAttribute('href', `/review/product/${productReviewId(PRODUCT_IDS.ajrakh)}`)
    expect(within(ajrakh).getByText('Pending review')).toBeInTheDocument()
    expect(within(ajrakh).getByText('₹2,499')).toBeInTheDocument()
    // Only a product waiting for review opens; it says so with a chevron. Names in semibold.
    expect(within(list).getAllByRole('link')).toHaveLength(3)
    expect(ajrakh.querySelector('[data-chevron]')!.closest('[aria-hidden="true"]')).not.toBeNull()
    expect(getComputedStyle(ajrakh).cursor).toBe('pointer')
    expect(isSemibold(within(ajrakh).getByText('Ajrakh Block-Print Kurta'))).toBe(true)
    const live = within(list).getByText('Handloom Cotton Shirt — Rust').closest('li')!
    expect(within(live).queryByRole('link')).toBeNull()
    expect(within(live).getByText('Live')).toBeInTheDocument()
    expect(live.querySelector('[data-chevron]')).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Suspend' }))
    const dialog = await screen.findByRole('dialog', { name: 'Suspend Kalki Studio?' })
    await user.type(within(dialog).getByRole('textbox', { name: 'Reason for suspending' }), 'Counterfeit labels reported by two buyers.')
    await user.click(within(dialog).getByRole('button', { name: 'Suspend vendor' }))
    expect(await screen.findByText('Suspended Kalki Studio. Their products are hidden from the app and new orders are paused.')).toBeInTheDocument()
    expect(db.vendors.find((v) => v.id === VENDOR_IDS.kalki)!.status).toBe('suspended')
    expect(shell.toasts()).toContainEqual({ level: 'success', message: 'Suspended Kalki Studio' })
    expect(await screen.findByRole('button', { name: 'Reactivate' })).toBeInTheDocument()
  })

  it('reactivates a suspended vendor', async () => {
    const { user, db } = renderModule({ route: `/vendors/${VENDOR_IDS.trendz}` })
    await heading('Trendz Outlet')
    expect(screen.getByText('“Three orders shipped with different products than listed.”')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Reactivate' }))
    await user.click(within(await screen.findByRole('dialog', { name: 'Reactivate Trendz Outlet?' })).getByRole('button', { name: 'Reactivate vendor' }))
    expect(await screen.findByText(/^Reactivated Trendz Outlet\./)).toBeInTheDocument()
    expect(db.vendors.find((v) => v.id === VENDOR_IDS.trendz)!.status).toBe('approved')
  })

  // Two clicks before the button redraws: the second request would be refused, and that refusal
  // would be shown over an action that worked.
  describe('one press is one request', () => {
    const clickTwice = (button: HTMLElement) =>
      act(() => {
        button.click()
        button.click()
      })
    const counted = (path: string) => {
      const sent = { count: 0 }
      server.use(http.post(path, () => void (sent.count += 1)))
      return sent
    }

    it('approving an application', async () => {
      const sent = counted('*/v1/admin/vendors/:id/approve')
      const { user, shell } = renderModule({ route: `/vendors/${VENDOR_IDS.rann}` })
      await heading('Rann Weaves')
      await user.type(screen.getByRole('textbox', { name: 'Commission' }), '12')
      await user.click(screen.getByRole('checkbox', { name: 'Vendor agreement signed (offline)' }))
      await user.click(screen.getByRole('checkbox', { name: OWN_WORK }))
      const approve = screen.getByRole('button', { name: 'Approve vendor' })
      await waitFor(() => expect(approve).toBeEnabled())
      clickTwice(approve)
      expect(await screen.findByText('Approved Rann Weaves. Aarti Chauhan has been emailed that the account is approved.')).toBeInTheDocument()
      await waitFor(() => expect(within(header()).getByText('Approved')).toBeInTheDocument())
      expect(sent.count).toBe(1)
      expect(shell.toasts()).toEqual([{ level: 'success', message: 'Approved Rann Weaves' }])
    })

    it('reactivating', async () => {
      const sent = counted('*/v1/admin/vendors/:id/approve')
      const { user, shell } = renderModule({ route: `/vendors/${VENDOR_IDS.trendz}` })
      await heading('Trendz Outlet')
      await user.click(screen.getByRole('button', { name: 'Reactivate' }))
      const dialog = await screen.findByRole('dialog', { name: 'Reactivate Trendz Outlet?' })
      clickTwice(within(dialog).getByRole('button', { name: 'Reactivate vendor' }))
      expect(await screen.findByText(/^Reactivated Trendz Outlet\./)).toBeInTheDocument()
      expect(sent.count).toBe(1)
      expect(shell.toasts()).toHaveLength(1)
    })

    it('rejecting with a reason', async () => {
      const sent = counted('*/v1/admin/vendors/:id/reject')
      const { user, shell } = renderModule({ route: `/vendors/${VENDOR_IDS.rann}` })
      await heading('Rann Weaves')
      await user.click(screen.getByRole('button', { name: 'Reject' }))
      const dialog = await screen.findByRole('dialog', { name: 'Reject Rann Weaves?' })
      await user.type(within(dialog).getByRole('textbox', { name: 'Reason for rejecting' }), 'We are not taking shawls this season.')
      clickTwice(within(dialog).getByRole('button', { name: 'Reject application' }))
      expect(await screen.findByText('Rejected Rann Weaves. Aarti Chauhan has been emailed your reason.')).toBeInTheDocument()
      await waitFor(() => expect(within(header()).getByText('Rejected')).toBeInTheDocument())
      expect(sent.count).toBe(1)
      expect(shell.toasts()).toHaveLength(1)
    })

    it('asking for more information, which the server would send twice', async () => {
      const sent = counted('*/v1/admin/vendors/:id/request-info')
      const { user, shell } = renderModule({ route: `/vendors/${VENDOR_IDS.rann}` })
      await heading('Rann Weaves')
      await user.click(screen.getByRole('button', { name: 'Ask for more info' }))
      const dialog = await screen.findByRole('dialog', { name: 'Ask Rann Weaves for more information' })
      await user.type(within(dialog).getByRole('textbox', { name: 'What do you need to know?' }), 'Do you weave the wool shawls yourselves?')
      clickTwice(within(dialog).getByRole('button', { name: 'Send question' }))
      expect(await screen.findByText('Asked Rann Weaves for more information. Aarti Chauhan gets your question by email.')).toBeInTheDocument()
      await waitFor(() => expect(within(header()).getByText('More info asked')).toBeInTheDocument())
      expect(sent.count).toBe(1)
      expect(shell.toasts()).toHaveLength(1)
    })
  })

  it('shows a rejected vendor’s recorded reason and offers no actions', async () => {
    renderModule({ route: `/vendors/${VENDOR_IDS.quick}` })
    await heading('QuickFashion Hub')
    const banner = screen.getByRole('status', { name: 'Why this application was rejected' })
    expect(within(banner).getByText(/^Rejected on .* by Reviewer$/)).toBeInTheDocument()
    expect(within(banner).getByText('“Shazlo lists independent labels that make their own pieces.”')).toBeInTheDocument()
    for (const name of ['Approve vendor', 'Reject', 'Ask for more info', 'Suspend', 'Reactivate']) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
  })

  it('shows the activity timeline in words', async () => {
    const { user } = renderModule({ route: `/vendors/${VENDOR_IDS.kaaya}?tab=activity` })
    await heading('Kaaya Ethnic')
    expect(screen.getByRole('tab', { name: 'Activity 2' })).toHaveAttribute('aria-selected', 'true')
    const timeline = screen.getByRole('list', { name: 'Activity, newest first' })
    const items = within(timeline).getAllByRole('listitem')
    expect(items).toHaveLength(2)
    expect(within(items[0]!).getByText('Asked for more information')).toBeInTheDocument()
    expect(isSemibold(within(items[0]!).getByText('Asked for more information'))).toBe(true)
    expect(within(items[0]!).getByText(/by Reviewer/)).toBeInTheDocument()
    expect(within(items[0]!).getByText('“Which pieces do you make yourselves, and which do you resell?”')).toBeInTheDocument()
    expect(within(items[1]!).getByText('Applied')).toBeInTheDocument()
    expect(within(items[1]!).getByText(/by Sana Mirza/)).toBeInTheDocument()

    await openTab(user, /^Products 0/)
    expect(await screen.findByRole('heading', { name: 'No products yet' })).toBeInTheDocument()
  })

  it('links to a brand page waiting for review', async () => {
    const { user } = renderModule({ route: `/vendors/${VENDOR_IDS.nila}` })
    await heading('Nila Handloom')
    await openTab(user, /^Brand page/)
    expect(await screen.findByRole('link', { name: 'Review the submitted brand page' })).toHaveAttribute('href', `/review/brand/${brandReviewId(VENDOR_IDS.nila)}`)
    expect(screen.getByText('Their brand page is live in the app.')).toBeInTheDocument()
  })

  it('offers another try when it could not check for a waiting brand page', async () => {
    let down = true
    server.use(http.get('*/v1/admin/queue', () => (down ? HttpResponse.json({ error: { code: 'bad_request', message: 'Down', request_id: 'r' } }, { status: 400 }) : undefined)))
    const { user } = renderModule({ route: `/vendors/${VENDOR_IDS.nila}?tab=brand` })
    await heading('Nila Handloom')
    expect(await screen.findByText('We could not check for a waiting brand page.')).toBeInTheDocument()
    down = false
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('link', { name: 'Review the submitted brand page' })).toBeInTheDocument()
    expect(screen.queryByText('We could not check for a waiting brand page.')).toBeNull()
  })

  it('says when no brand page is waiting', async () => {
    const { user } = renderModule({ route: `/vendors/${VENDOR_IDS.rann}?tab=brand` })
    await heading('Rann Weaves')
    expect(await screen.findByText('No brand page changes are waiting for review.')).toBeInTheDocument()
    expect(screen.getByText('No brand page is live in the app yet.')).toBeInTheDocument()
    await openTab(user, /^Application/)
    expect(screen.getByRole('region', { name: 'Approval settings' })).toBeInTheDocument()
  })

  it('shows not found for an unknown vendor', async () => {
    const { shell } = renderModule({ route: '/vendors/5a2e0000-0000-4000-8000-0000000000ff' })
    expect(await screen.findByRole('heading', { level: 1, name: 'We could not find that vendor' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to All vendors' })).toHaveAttribute('href', '/vendors')
    await waitFor(() => expect(shell.titles()).toContainEqual({ path: '/vendors/5a2e0000-0000-4000-8000-0000000000ff', title: 'Vendor not found' }))
  })

  it('shows not found, not an error to retry, for a mistyped link vendor-api cannot read', async () => {
    // vendor-api answers 422, not 404, for an id that is no UUID.
    const unreadable = () => HttpResponse.json({ error: { code: 'validation_error', message: 'Request validation failed', request_id: 'r', details: [{ loc: ['path', 'vendor_id'], msg: 'Input should be a valid UUID', type: 'uuid_parsing' }] } }, { status: 422 })
    server.use(http.get('*/v1/admin/vendors/:id', unreadable), http.get('*/v1/admin/vendors/:id/store-details', unreadable), http.get('*/v1/admin/vendors/:id/products', unreadable))
    renderModule({ route: '/vendors/kalki-studio' })
    expect(await screen.findByRole('heading', { level: 1, name: 'We could not find that vendor' }, { timeout: 10_000 })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })

  it('keeps the typed reason in the dialog when the server fails, and sends it on the next try', async () => {
    server.use(http.post('*/v1/admin/vendors/:id/suspend', () => new HttpResponse(null, { status: 500 }), { once: true }))
    const { user, db } = renderModule({ route: `/vendors/${VENDOR_IDS.kalki}` })
    await heading('Kalki Studio')
    await user.click(screen.getByRole('button', { name: 'Suspend' }))
    const dialog = await screen.findByRole('dialog', { name: 'Suspend Kalki Studio?' })
    const reason = within(dialog).getByRole('textbox', { name: 'Reason for suspending' })
    await user.type(reason, 'Orders are not being shipped.')
    await user.click(within(dialog).getByRole('button', { name: 'Suspend vendor' }))
    expect(await within(dialog).findByText('That did not go through')).toBeInTheDocument()
    expect(reason).toHaveValue('Orders are not being shipped.')
    await user.click(within(dialog).getByRole('button', { name: 'Suspend vendor' }))
    await waitFor(() => expect(db.vendors.find((v) => v.id === VENDOR_IDS.kalki)!.status).toBe('suspended'))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('wraps a very long brand name in its dialogs', async () => {
    const { user, db } = renderModule({ route: `/vendors/${VENDOR_IDS.kalki}` })
    const name = 'Kalakari'.repeat(25)
    db.vendors.find((v) => v.id === VENDOR_IDS.kalki)!.brand_name = name
    await heading(name)
    await user.click(screen.getByRole('button', { name: 'Suspend' }))
    const dialog = await screen.findByRole('dialog', { name: `Suspend ${name}?` })
    expect(within(dialog).getByRole('heading', { level: 2 })).toHaveStyle({ overflowWrap: 'anywhere' })
  })

  it('stops a reason past 2000 characters in the dialog, in plain words, and sends nothing', async () => {
    let sent = 0
    server.use(http.post('*/v1/admin/vendors/:id/suspend', () => { sent += 1; return new HttpResponse(null, { status: 500 }) }))
    const { user } = renderModule({ route: `/vendors/${VENDOR_IDS.kalki}` })
    await heading('Kalki Studio')
    await user.click(screen.getByRole('button', { name: 'Suspend' }))
    const dialog = await screen.findByRole('dialog', { name: 'Suspend Kalki Studio?' })
    const reason = within(dialog).getByRole('textbox', { name: 'Reason for suspending' })
    await user.click(reason)
    await user.paste('a'.repeat(2001))
    await user.click(within(dialog).getByRole('button', { name: 'Suspend vendor' }))
    expect(await within(dialog).findByText('Keep it to 2000 characters.')).toBeInTheDocument()
    expect(sent).toBe(0)
  })
})
