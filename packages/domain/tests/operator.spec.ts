import { describe, expect, it } from 'vitest'
import { isHumanActor, mintOperatorId, Operator, OPERATOR_ID_RE, operatorIdFromRef, operatorRef, parseActorRef } from '../src/index.ts'

const never = () => false

describe('operator id', () => {
  it('slugs a sign-in name into a readable id', () => {
    expect(mintOperatorId('Laurenz.Ruzicka', never)).toBe('laurenz-ruzicka')
    expect(mintOperatorId('anna', never)).toBe('anna')
  })

  it('never mints an id containing a colon, whatever the sign-in name holds', () => {
    // parseActorRef splits on ':' — a colon in the id would make a person parse as a persona instance.
    const id = mintOperatorId('ldap:cn=bob,dc=x', never)
    expect(id).not.toContain(':')
    expect(OPERATOR_ID_RE.test(id)).toBe(true)
  })

  it('falls back to a usable id when the name slugs to nothing', () => {
    expect(OPERATOR_ID_RE.test(mintOperatorId('###', never))).toBe(true)
  })

  it('suffixes on collision so two sign-in names never share an id', () => {
    const taken = new Set(['bob'])
    const second = mintOperatorId('Bob', id => taken.has(id))
    expect(second).toBe('bob-2')
  })
})

describe('operator actor references', () => {
  it('round-trips through the domain actor grammar as a person', () => {
    const ref = operatorRef('laurenz-ruzicka')
    expect(ref).toBe('human:laurenz-ruzicka')
    expect(isHumanActor(ref)).toBe(true)
    expect(parseActorRef(ref).character_id).toBe('laurenz-ruzicka')
    expect(operatorIdFromRef(ref)).toBe('laurenz-ruzicka')
  })

  it('reads the bare legacy actor as a person with no operator', () => {
    expect(isHumanActor('human')).toBe(true)
    expect(operatorIdFromRef('human')).toBeUndefined()
    expect(operatorIdFromRef('budget:atlas:mira')).toBeUndefined()
  })
})

describe('operator record', () => {
  it('defaults to a member who is not disabled', () => {
    const op = Operator.parse({ id: 'anna', external_name: 'anna', display_name: 'Anna', created_at: 1, last_seen_at: 1 })
    expect(op.level).toBe('member')
    expect(op.disabled).toBe(false)
  })

  it('refuses an id the actor grammar cannot carry', () => {
    expect(() => Operator.parse({ id: 'a:b', external_name: 'a', display_name: 'A', created_at: 1, last_seen_at: 1 })).toThrow()
  })
})
