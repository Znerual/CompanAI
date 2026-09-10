import { describe, expect, it } from 'vitest'
import * as floor from '../src/floor.ts'

const voice = (actor: string, display_name: string, role: string) => ({ actor, display_name, role })
const eng = voice('engineering:proj:default', 'Jonas', 'engineering')
const mgmt = voice('management:proj:default', 'Marta', 'management')
const sci = voice('scientific:proj:ada', 'Ada', 'scientific')
const room = [eng, mgmt, sci]
const turn = (speaker: string, round: number, over: Partial<floor.Spoken> = {}): floor.Spoken => ({ speaker, round, kind: 'agent', ...over })

describe('the floor', () => {
  it('counts silence from the turns, and counts someone who never spoke as silent all along', () => {
    const s = floor.silence(room, [turn(eng.actor, 1), turn(mgmt.actor, 3)], 4)
    expect(s.get(eng.actor)).toBe(3)
    expect(s.get(mgmt.actor)).toBe(1)
    expect(s.get(sci.actor)).toBe(4)
  })

  it('ignores private turns and system notes when counting silence', () => {
    const s = floor.silence(room, [turn(eng.actor, 3, { private: true }), turn(mgmt.actor, 3, { kind: 'system' })], 3)
    expect(s.get(eng.actor)).toBe(3)
    expect(s.get(mgmt.actor)).toBe(3)
  })

  it('reads a mention by handle, display name or role', () => {
    expect(floor.mentioned(room, 'what does @ada think?').map(p => p.actor)).toEqual([sci.actor])
    expect(floor.mentioned(room, '@Marta over to you').map(p => p.actor)).toEqual([mgmt.actor])
    expect(floor.mentioned(room, 'a question for @engineering').map(p => p.actor)).toEqual([eng.actor])
    expect(floor.mentioned(room, 'no mention here')).toEqual([])
  })

  it('adds a long-silent colleague while a seat is free', () => {
    const silence = new Map([[eng.actor, 0], [mgmt.actor, 0], [sci.actor, 3]])
    expect(floor.balance(room, [eng], silence, 2).map(p => p.actor)).toEqual([eng.actor, sci.actor])
  })

  it('gives the last seat to the longest-silent voice when every pick just spoke', () => {
    const silence = new Map([[eng.actor, 1], [mgmt.actor, 1], [sci.actor, 4]])
    expect(floor.balance(room, [eng, mgmt], silence, 2).map(p => p.actor)).toEqual([eng.actor, sci.actor])
  })

  it('leaves a full pick alone when someone in it has been waiting too', () => {
    const silence = new Map([[eng.actor, 3], [mgmt.actor, 1], [sci.actor, 2]])
    expect(floor.balance(room, [eng, mgmt], silence, 2).map(p => p.actor)).toEqual([eng.actor, mgmt.actor])
  })

  it('continues an exchange to whoever was addressed, until their turns run out', () => {
    const taken = new Map([[eng.actor, 1]])
    expect(floor.nextInCrosstalk(room, eng, 'good point @ada', taken)?.actor).toBe(sci.actor)
    expect(floor.nextInCrosstalk(room, eng, 'as I said @engineering', taken)).toBeUndefined()
    taken.set(sci.actor, floor.CROSSTALK_MAX_TURNS_EACH)
    expect(floor.nextInCrosstalk(room, eng, 'again @ada', taken)).toBeUndefined()
  })

  it('offers the floor to the colleague the round talked past, and to nobody in an empty round', () => {
    const silence = new Map([[eng.actor, 0], [mgmt.actor, 2], [sci.actor, 4]])
    expect(floor.offersFloor(room, silence, new Set([eng.actor]), 2)?.actor).toBe(sci.actor)
    expect(floor.offersFloor(room, silence, new Set([eng.actor, sci.actor, mgmt.actor]), 3)).toBeUndefined()
    expect(floor.offersFloor(room, silence, new Set([eng.actor]), 0)).toBeUndefined()
  })

  it('reads a declined floor, in the shapes a model writes it', () => {
    for (const t of ['PASS', 'pass', '**PASS**', '(pass)', 'Pass.', '  pass  ', '']) expect(floor.declined(t), t).toBe(true)
    for (const t of ['PASS on the budget question', 'I pass this to Ada']) expect(floor.declined(t), t).toBe(false)
  })

  it('knows whether the room already asked the human something', () => {
    expect(floor.roomAsked(['We should ship the slice.', 'Which segment do you want first?'])).toBe(true)
    expect(floor.roomAsked(['Is that the constraint? Then I would cut scope.'])).toBe(true)
    expect(floor.roomAsked(['We should ship the slice.', 'Agreed.'])).toBe(false)
  })
})
