import { describe, expect, it } from 'vitest'
import { CompanaiStore } from '@companai/store'
import { Operators, requiresAdmin } from '../src/operators.ts'

const enabled = { enabled: true, userHeader: 'remote-user', displayHeader: 'remote-name', groupsHeader: 'remote-groups', adminGroup: 'companai-admins', logoutUrl: '/logout' }
const disabled = { ...enabled, enabled: false }

const make = (identity = enabled) => {
  const store = CompanaiStore.memory()
  // Watching only ever names a project the company has; the service ignores anything else.
  for (const id of ['atlas', 'beta']) store.projects.put({ id, display_name: id, kind: 'delivery', process_ids: [], protected_dirs: [], template_review: {}, default_booking: false, created_by: 'human', created_at: 1 } as never)
  return new Operators(store, () => identity)
}

describe('identifying the Operator behind a request', () => {
  it('names nobody when identity is off, and the company writes the legacy actor', () => {
    const ops = make(disabled)
    expect(ops.identify({})).toBeUndefined()
    expect(ops.actor()).toBe('human')
  })

  it('refuses a request that carries no identity when identity is on', () => {
    // Without this the proxy is decorative: anything reaching the port directly would act unattributed.
    expect(() => make().identify({})).toThrow(/identity/i)
  })

  it('mints an Operator the first time a sign-in name is seen, and reuses it after', () => {
    const ops = make()
    const first = ops.identify({ 'remote-user': 'Laurenz.Ruzicka', 'remote-name': 'Laurenz Ruzicka' })!
    const second = ops.identify({ 'remote-user': 'Laurenz.Ruzicka', 'remote-name': 'Laurenz R.' })!
    expect(first.id).toBe('laurenz-ruzicka')
    expect(second.id).toBe(first.id)
    expect(second.display_name).toBe('Laurenz R.')
    expect(ops.list()).toHaveLength(1)
  })

  it('takes the level from the proxy group on every request, in both directions', () => {
    const ops = make()
    expect(ops.identify({ 'remote-user': 'anna', 'remote-groups': 'dev,companai-admins' })!.level).toBe('admin')
    expect(ops.identify({ 'remote-user': 'anna', 'remote-groups': 'dev' })!.level).toBe('member')
  })

  it('refuses a deactivated Operator', () => {
    const ops = make()
    const op = ops.identify({ 'remote-user': 'bob' })!
    ops.setDisabled(op.id, true)
    expect(() => ops.identify({ 'remote-user': 'bob' })).toThrow(/deactivated/i)
  })

  it('refuses to deactivate the last admin, which nobody could undo', () => {
    const ops = make()
    const admin = ops.identify({ 'remote-user': 'root', 'remote-groups': 'companai-admins' })!
    ops.identify({ 'remote-user': 'anna' })
    // identify() refuses a disabled Operator before it reads their group, so re-enabling is not reachable from the console.
    expect(() => ops.setDisabled(admin.id, true)).toThrow(/only admin/i)
  })

  it('refuses to deactivate yourself', () => {
    const ops = make()
    const admin = ops.identify({ 'remote-user': 'root', 'remote-groups': 'companai-admins' })!
    ops.identify({ 'remote-user': 'second', 'remote-groups': 'companai-admins' })
    expect(() => ops.run(admin, () => ops.setDisabled(admin.id, true))).toThrow(/themselves/i)
  })

  it('does not write a row on every read', () => {
    const ops = make()
    const first = ops.identify({ 'remote-user': 'anna', 'remote-name': 'Anna' })!
    const again = ops.identify({ 'remote-user': 'anna', 'remote-name': 'Anna' })!
    expect(again.last_seen_at).toBe(first.last_seen_at)
  })

  it('keeps the id when a sign-in name is rebound, so decided history still resolves', () => {
    const ops = make()
    const op = ops.identify({ 'remote-user': 'bob' })!
    ops.rebind(op.id, 'robert')
    expect(ops.identify({ 'remote-user': 'robert' })!.id).toBe(op.id)
    expect(ops.list()).toHaveLength(1)
  })
})

describe('what an Operator acts as', () => {
  it('writes the Operator reference while a request is being served', () => {
    const ops = make()
    const op = ops.identify({ 'remote-user': 'anna' })!
    expect(ops.run(op, () => ops.actor())).toBe('human:anna')
    expect(ops.actor()).toBe('human')
  })
})

describe('admin ops', () => {
  it('reserves what changes cost and routing, and leaves the work alone', () => {
    for (const op of ['endpoints.save', 'endpoints.delete', 'credentials.set', 'settings.mutate', 'models.set_tier', 'guidelines.set', 'runs.set_budget', 'traces.prune', 'traces.adopt', 'system.drain', 'system.undrain', 'operators.rebind']) expect(requiresAdmin(op)).toBe(true)
    for (const op of ['inbox.list', 'proposals.decide', 'runs.create', 'meetings.say', 'endpoints.list', 'operators.me']) expect(requiresAdmin(op)).toBe(false)
  })

  it('stops a member and lets an admin through', () => {
    const ops = make()
    const member = ops.identify({ 'remote-user': 'anna' })!
    const admin = ops.identify({ 'remote-user': 'root', 'remote-groups': 'companai-admins' })!
    expect(() => ops.run(member, () => ops.assertAllowed('endpoints.save'))).toThrow(/admin/i)
    expect(() => ops.run(admin, () => ops.assertAllowed('endpoints.save'))).not.toThrow()
    expect(() => ops.run(member, () => ops.assertAllowed('runs.create'))).not.toThrow()
  })

  it('lets a single-seat company through when identity is off', () => {
    const ops = make(disabled)
    expect(() => ops.assertAllowed('endpoints.save')).not.toThrow()
  })
})

describe('watching a project', () => {
  it('starts empty, and is the Operator\'s own to change', () => {
    const ops = make()
    const anna = ops.identify({ 'remote-user': 'anna' })!
    expect(ops.watching(anna.id)).toEqual([])
    ops.watch(anna.id, 'atlas')
    expect(ops.watching(anna.id)).toEqual(['atlas'])
    ops.unwatch(anna.id, 'atlas')
    expect(ops.watching(anna.id)).toEqual([])
  })

  it('is idempotent, so acting twice in a project does not list it twice', () => {
    const ops = make()
    const anna = ops.identify({ 'remote-user': 'anna' })!
    ops.watch(anna.id, 'atlas')
    ops.watch(anna.id, 'atlas')
    expect(ops.watching(anna.id)).toEqual(['atlas'])
  })

  it('is one Operator\'s attention, not another\'s', () => {
    const ops = make()
    const anna = ops.identify({ 'remote-user': 'anna' })!
    const bob = ops.identify({ 'remote-user': 'bob' })!
    ops.watch(anna.id, 'atlas')
    expect(ops.watching(bob.id)).toEqual([])
  })

  it('keeps work with no project visible to everyone (ADR 0019)', () => {
    const ops = make()
    ops.watch(ops.identify({ 'remote-user': 'anna' })!.id, 'atlas')
    // The seat carries the watch list, and `identify` re-reads the row on every request — so a request started after
    // the change sees it.
    const anna = ops.identify({ 'remote-user': 'anna' })!
    const items = [{ project_id: 'atlas' }, { project_id: 'beta' }, {}]
    expect(ops.run(anna, () => items.filter(i => ops.reaches(i.project_id)))).toEqual([{ project_id: 'atlas' }, {}])
  })

  it('reaches everything when nobody is identified, so a dev checkout sees its whole company', () => {
    const ops = make(disabled)
    expect(ops.reaches('atlas')).toBe(true)
    expect(ops.reaches(undefined)).toBe(true)
  })
})
