import { expect, type APIRequestContext } from '@playwright/test'
import { E2E } from './env'

interface Found {
  messages: { ID: string; Subject: string }[]
}

/** The text of the newest email to this address whose subject matches, waiting for it to arrive. */
export async function emailTo(request: APIRequestContext, to: string, subject: RegExp): Promise<string> {
  let id = ''
  await expect
    .poll(
      async () => {
        const answer = await request.get(`${E2E.mailpitUrl}/api/v1/search`, { params: { query: `to:"${to}"` } })
        const found = (await answer.json()) as Found
        id = found.messages.find((message) => subject.test(message.Subject))?.ID ?? ''
        return id !== ''
      },
      { message: `an email to ${to} about ${subject}`, timeout: 30_000 },
    )
    .toBe(true)
  const message = (await (await request.get(`${E2E.mailpitUrl}/api/v1/message/${id}`)).json()) as { Text: string }
  return message.Text
}

/** The portal link in an email, such as `/verify-email#token=…`. */
export function linkIn(text: string, path: string): string {
  const found = new RegExp(`${E2E.portalUrl}${path}#token=[A-Za-z0-9_%.-]+`).exec(text)
  expect(found, `a ${path} link in the email`).not.toBeNull()
  return found![0]
}
