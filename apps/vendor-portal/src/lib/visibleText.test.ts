import { describe, expect, it } from 'vitest'
import { visibleLine, visibleText } from './visibleText'

describe('visibleLine and visibleText', () => {
  it('drop what cannot be seen and keep the joiners Indian scripts need', () => {
    expect(visibleLine('Hand\u00ADloom\u200E cot\u200Bton\uFEFF')).toBe('Handloom cotton')
    expect(visibleLine('\u202A+91 98270 18138\u202C')).toBe('+91 98270 18138')
    expect(visibleLine('क्\u200Dष क्\u200Cष')).toBe('क्\u200Dष क्\u200Cष')
    expect(visibleLine('a\u0000b\u0007c')).toBe('abc')
  })

  it('keep the words apart and only text blocks keep their lines', () => {
    expect(visibleLine(' one\ttwo\n three ')).toBe('one two three')
    expect(visibleText('one\r\ntwo\tthree\n\nfour\u2028 ')).toBe('one\ntwo three\n\nfour')
  })

  it('leave ordinary text, emoji and other scripts as they are', () => {
    for (const text of ['Ajrakh (naturally dyed), 100% cotton', 'हाथ से बुना', 'Soft 🧵 & light', '']) {
      expect(visibleLine(text)).toBe(text)
      expect(visibleText(text)).toBe(text)
    }
  })
})
