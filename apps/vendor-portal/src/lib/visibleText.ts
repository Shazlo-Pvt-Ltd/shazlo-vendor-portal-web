// Characters nobody can see and vendor-api refuses ("Remove hidden or control characters"): soft
// hyphens, direction marks, zero-width spaces, byte order marks. They come along with text pasted
// from Word, WhatsApp or a phone's contacts, and a seller could not find them to remove them. The
// zero-width joiners stay: Indian scripts are written with them (core/validation.py keeps them too).
const HIDDEN = /(?![\u200C\u200D])[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu

/** One line of text, trimmed, with nothing hidden in it. */
export const visibleLine = (text: string) => text.replace(/\s+/g, ' ').replace(HIDDEN, '').trim()

/** The same, keeping the line breaks. */
export const visibleText = (text: string) =>
  text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\t/g, ' ').replace(HIDDEN, ''))
    .join('\n')
    .trim()
