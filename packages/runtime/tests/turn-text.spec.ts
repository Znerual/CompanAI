import { describe, expect, it } from 'vitest'
import { splitSentences } from '../src/meetings.ts'

/** Turns are clamped to `reply_sentences + 1`, so what counts as a sentence decides what the human gets to read. */
describe('sentence ends in a meeting turn', () => {
  it('does not end a sentence inside a URL, a date, a domain or a decimal', () => {
    // The real answer that lost its link: the clamp counted `https://www.` and `kiras.` as two sentences.
    const answer = 'The detailed K-PASS 2026 call text lives at the KIRAS call page: https://www.kiras.at/service/aktuelle-ausschreibungen/ (overview: https://foerderkompass.at/foerderungen/fte/kiras-k-pass-sicherheitsforschung/), and I dispatched a worker (job_504d720365b2) to pull the exact paragraph verbatim.'
    expect(splitSentences(answer)).toHaveLength(1)
    // …and the one that lost its second deadline.
    const calls = 'Yes, two verified live calls: FFG K-PASS 2026 (deadline 26.02.2027, one-to-one fit) and EIC Pathfinder Challenges (deadline 28.02.2027). On the drone track the fit is UAS detection.'
    const parts = splitSentences(calls)
    expect(parts).toHaveLength(2)
    expect(parts[0]).toContain('28.02.2027')
    expect(splitSentences('EER is 2.8 % at 500 dpi. Good enough.')).toHaveLength(2)
    expect(splitSentences('Write to mail@fdoc.ffg.at for the call text. Then wait.')).toHaveLength(2)
  })

  it('does not end a sentence after an abbreviation or an initial', () => {
    expect(splitSentences('EER is approx. 3 % with pose correction, e.g. at 500 dpi. Next point.')).toHaveLength(2)
    expect(splitSentences('Ask J. Grosz about the patent stack. Then decide.')).toHaveLength(2)
    expect(splitSentences('See Fig. 4 of the NIST report. It shows the curve.')).toHaveLength(2)
    expect(splitSentences('Der Termin ist der 28. Februar 2027. Danach ist Schluss.')).toHaveLength(2)
  })

  it('ends sentences where a reader would', () => {
    expect(splitSentences('One. Two. Three.')).toHaveLength(3)
    expect(splitSentences('Is that verified? Yes! It is.')).toHaveLength(3)
    expect(splitSentences('We are not sure yet… The worker is still running.')).toHaveLength(2)
    expect(splitSentences('He said "we will publish it later." Then he left.')).toHaveLength(2)
    expect(splitSentences('No trailing punctuation here')).toEqual(['No trailing punctuation here'])
    expect(splitSentences('')).toEqual([''])
  })

  it('keeps every character: the parts rejoin to the original', () => {
    for (const text of [
      'A first sentence. A second one with a link https://x.at/y (and a note). A third.',
      'Deadline 26.02.2027, then approx. 3 % EER — see Fig. 2. Done.',
      'One sentence only',
    ]) expect(splitSentences(text).join('')).toBe(text)
  })
})
