/**
 * A small W3C WebDriver client for real Safari, which Playwright cannot drive (its WebKit is not
 * Safari): the Mac's own through `safaridriver`, and the iOS Simulator's through Appium.
 */
import { request } from 'node:http'

const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf'

export type Element = Record<typeof ELEMENT, string>

export class Safari {
  private constructor(private readonly session: string) {}

  /** The simulator's first Safari can take longer to appear than safaridriver waits, so it gets three goes. */
  static async open(driver: string, capabilities: Record<string, unknown>): Promise<Safari> {
    for (let go = 1; ; go++) {
      try {
        const { sessionId } = await call<{ sessionId: string }>('POST', `${driver}/session`, { capabilities: { alwaysMatch: capabilities } })
        return new Safari(`${driver}/session/${sessionId}`)
      } catch (error) {
        if (go === 3) throw error
      }
    }
  }

  close = () => call('DELETE', this.session)
  go = (url: string) => call('POST', `${this.session}/url`, { url })
  run = <T>(script: string, ...args: unknown[]) => call<T>('POST', `${this.session}/execute/sync`, { script, args })
  screenshot = async () => Buffer.from(await call<string>('GET', `${this.session}/screenshot`), 'base64')
  resize = (width: number, height: number) => call('POST', `${this.session}/window/rect`, { width, height })
  /** An iframe, or null for the page itself. */
  enter = (frame: Element | null) => call('POST', `${this.session}/frame`, { id: frame })

  async find(css: string): Promise<Element> {
    return this.until(`an element ${css}`, () => call<Element>('POST', `${this.session}/element`, { using: 'css selector', value: css }))
  }
  async type(css: string, text: string): Promise<void> {
    const element = `${this.session}/element/${(await this.find(css))[ELEMENT]}`
    // On a busy Mac safaridriver can lose a letter, so what arrived is read back and typed again.
    for (let go = 1; ; go++) {
      await call('POST', `${element}/value`, { text })
      const typed = await call<string>('GET', `${element}/property/value`)
      if (typed === text) return
      const lost = [...text].findIndex((letter, i) => letter !== typed[i])
      const problem = `Typed ${text.length} letters into ${css} and ${typed.length} arrived, the first one lost is number ${lost + 1}`
      if (go === 4) throw new Error(problem)
      console.log(`${problem}; typing it again`)
      await call('POST', `${element}/clear`, {})
    }
  }
  async click(css: string): Promise<void> {
    const element = await this.find(css)
    await call('POST', `${this.session}/element/${element[ELEMENT]}/click`, {})
  }

  /** Tries again until `read` gives something truthy. */
  async until<T>(what: string, read: () => Promise<T>, timeout = 30_000): Promise<T> {
    const end = Date.now() + timeout
    let last: unknown = 'nothing yet'
    while (Date.now() < end) {
      try {
        const value = await read()
        if (value) return value
      } catch (error) {
        last = error
      }
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    throw new Error(`Waited ${timeout / 1000} s for ${what}: ${String(last)}`)
  }
}

/** Not `fetch`, which gives up after five minutes: an iPhone's first session can take longer. */
function call<T = unknown>(method: string, url: string, body?: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    const sent = request(url, { method, headers: { 'Content-Type': 'application/json' } }, (response) => {
      let text = ''
      response.setEncoding('utf8').on('data', (part: string) => (text += part)).on('error', reject)
      response.on('end', () => {
        try {
          const { value } = JSON.parse(text) as { value: T & { error?: string; message?: string } }
          if (response.statusCode === 200) resolve(value)
          else reject(new Error(`${method} ${url.replace(/.*\/session\/[^/]+/, '')}: ${value?.error} ${value?.message}`))
        } catch (error) {
          reject(error as Error)
        }
      })
    })
    sent.on('error', reject)
    sent.end(body === undefined ? undefined : JSON.stringify(body))
  })
}
