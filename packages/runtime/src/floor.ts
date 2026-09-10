/**
 * The floor — who speaks in a meeting round, for how long an exchange runs, and who is invited when the room has
 * talked past someone.
 *
 * These are the meeting's rules rather than its plumbing, and they were spread over a 60-line round plus five
 * one-purpose methods and four module constants: readable only by reading all of it, and reachable in a test only
 * by scripting a whole meeting through a live-ish agent. They need nothing but the participants and the turns
 * already taken, so they are pure here, and the facilitator model sits outside as one adapter that proposes a
 * pick this module then makes fair.
 */

/** As much of a participant as the floor cares about. */
export interface Voice { actor: string; display_name: string; role: string }
/** As much of a turn as the floor cares about. */
export interface Spoken { speaker: string; round: number; kind: string; private?: boolean }

/** How far a crosstalk exchange may run before it is ping-pong. */
export const CROSSTALK_MAX_HOPS = 3
/** Turns one person may take inside a single exchange. */
export const CROSSTALK_MAX_TURNS_EACH = 2
/** Rounds of silence after which a colleague is offered the floor. */
export const SPACE_AFTER_ROUNDS = 2
/** A declined floor: the whole reply, and nothing else. */
export const PASS_RE = /^\(?\**pass\**\.?\)?$/i

/** The @handle a participant answers to: the character id, or the role when the character is the auto-created `default`. */
export function handleOf(p: Voice): string {
  const parts = p.actor.split(':')
  const character = parts.length >= 3 ? parts.slice(2).join(':') : undefined
  return character && character !== 'default' ? character : p.role
}

/**
 * Rounds since each participant last said something. Derived from the turns, so it survives a restart and needs
 * no state of its own; someone who never spoke counts as silent for as many rounds as the meeting has had.
 */
export function silence(participants: readonly Voice[], turns: readonly Spoken[], round: number): Map<string, number> {
  const last = new Map<string, number>()
  for (const t of turns) if (!t.private && (t.kind === 'agent' || t.kind === 'crosstalk')) last.set(t.speaker, t.round)
  return new Map(participants.map(p => [p.actor, round - (last.get(p.actor) ?? 0)]))
}

/** Participants a text addresses by @handle, @display name or @role. */
export function mentioned<P extends Voice>(participants: readonly P[], text: string, handle: (p: P) => string = handleOf): P[] {
  const low = text.toLowerCase()
  return participants.filter(p => low.includes(`@${handle(p).toLowerCase()}`) || low.includes(`@${p.display_name.toLowerCase()}`) || low.includes(`@${p.role.toLowerCase()}`))
}

/**
 * Fairness on top of the facilitator's pick. The model, asked for "1 to 2", reliably answered 1 — five rounds of
 * one live meeting went to the same persona while two colleagues sat silent with pre-reads nobody read out. So a
 * voice silent for {@link SPACE_AFTER_ROUNDS} rounds is added while a seat is free, and if every seat went to
 * someone who also spoke in the last round, the longest-silent participant takes the last one.
 */
export function balance<P extends Voice>(participants: readonly P[], picked: readonly P[], silence: Map<string, number>, max: number): P[] {
  const longestSilent = [...participants]
    .filter(p => !picked.some(q => q.actor === p.actor) && (silence.get(p.actor) ?? 0) >= SPACE_AFTER_ROUNDS)
    .sort((a, b) => (silence.get(b.actor) ?? 0) - (silence.get(a.actor) ?? 0))[0]
  if (!longestSilent) return [...picked]
  if (picked.length < max) return [...picked, longestSilent]
  return picked.every(p => (silence.get(p.actor) ?? 0) <= 1) ? [...picked.slice(0, max - 1), longestSilent] : [...picked]
}

/**
 * Who the last speaker handed to, if the exchange continues: someone they addressed who is not themselves and
 * has not already used up their turns in this exchange.
 */
export function nextInCrosstalk<P extends Voice>(participants: readonly P[], from: P, text: string, turnsTaken: Map<string, number>, handle: (p: P) => string = handleOf): P | undefined {
  return mentioned(participants, text, handle).find(p => p.actor !== from.actor && (turnsTaken.get(p.actor) ?? 0) < CROSSTALK_MAX_TURNS_EACH)
}

/**
 * The colleague offered the floor once the exchange is over: the one silent longest among those the round has not
 * heard from. Nobody is invited into an empty round — there is nothing yet to add to.
 */
export function offersFloor<P extends Voice>(participants: readonly P[], silence: Map<string, number>, heard: ReadonlySet<string>, producedTurns: number): P | undefined {
  if (!producedTurns) return undefined
  return [...participants]
    .filter(p => !heard.has(p.actor) && (silence.get(p.actor) ?? 0) >= SPACE_AFTER_ROUNDS)
    .sort((a, b) => (silence.get(b.actor) ?? 0) - (silence.get(a.actor) ?? 0))[0]
}

/** Whether a reply declined the floor rather than taking a turn. */
export function declined(text: string): boolean { return !text || PASS_RE.test(text.trim()) }

/** Whether the room already put a question to the human, so the facilitator need not add one. */
export function roomAsked(texts: readonly string[]): boolean {
  return texts.some(t => /\?\s*$/.test(t.trim()) || /\?/.test(t.slice(-120)))
}
