/** What the console writes once it knows which person is at it, and what it refuses to a member. */
import { describe, expect, it } from 'vitest'
import { CompanaiApi, READ_OPS } from '../src/api.ts'
import { requiresAdmin } from '../src/operators.ts'
import { makeServices } from './harness.ts'

function api(identity = true) {
  const { services, ctx } = makeServices(async () => ({ text: 'ok' }))
  const { core, engine, decisions, meetings, autonomy } = services
  // The configuration is a frozen snapshot of the profile's live references, so a test changes it the way the
  // company does when a field is edited: by applying a new one.
  core.applyConfig({ ...core.config, identity: { ...core.config.identity, enabled: identity } })
  const a = new CompanaiApi(ctx as never, core, engine, decisions, meetings, autonomy)
  const call = async (op: string, params: Record<string, unknown> = {}) => {
    const fn = a.ops.get(op)
    if (!fn) throw new Error(`no op ${op}`)
    return fn(params)
  }
  const as = (user: string, groups = '') => core.operators.identify({ 'remote-user': user, 'remote-groups': groups })
  return { call, core, as }
}

describe('the Operator at the console', () => {
  it('is the actor on what they do, instead of the anonymous human', async () => {
    const { call, core, as } = api()
    const project = await core.operators.run(as('anna'), () => call('projects.create', { id: 'atlas', display_name: 'Atlas' })) as { created_by: string }
    expect(project.created_by).toBe('human:anna')
  })

  it('leaves the legacy actor on records when identity is off', async () => {
    const { call, core } = api(false)
    const project = await call('projects.create', { id: 'atlas', display_name: 'Atlas' }) as { created_by: string }
    expect(project.created_by).toBe('human')
  })

  it('keeps one shared seat in channels and meetings, whoever is speaking (ADR 0020)', async () => {
    const { call, core, as } = api()
    const meeting = await core.operators.run(as('anna'), () => call('meetings.meet_now', { agenda_md: '# Standup', participants: 'management', title: 'Standup' })) as { meeting: { id: string } }
    const said = await core.operators.run(as('anna'), () => call('meetings.say', { id: meeting.meeting.id, text: 'hello' })) as { turn: { speaker: string } }
    expect(said.turn.speaker).toBe('human')
  })
})

describe('admin ops', () => {
  it('are refused to a member and allowed to an admin', async () => {
    const { call, core, as } = api()
    const member = as('anna'), admin = as('root', 'companai-admins')
    await expect(core.operators.run(member, async () => { core.operators.assertAllowed('endpoints.save'); return call('endpoints.list') })).rejects.toThrow(/admin/i)
    expect(() => core.operators.run(admin, () => core.operators.assertAllowed('endpoints.save'))).not.toThrow()
  })

  it('never reserve an op the console polls, which would 403 a member on every refresh', () => {
    for (const op of ['inbox.list', 'state', 'projects.list', 'endpoints.list', 'operators.me', 'operators.list']) {
      expect(requiresAdmin(op)).toBe(false)
    }
  })

  it('lists the Operator ops the console may poll as reads', () => {
    expect(READ_OPS.test('operators.me')).toBe(true)
    expect(READ_OPS.test('operators.list')).toBe(true)
    expect(READ_OPS.test('operators.rebind')).toBe(false)
  })
})

describe('what the console needs to explain itself', () => {
  it('names the group that makes an Operator an admin, because the console cannot guess it', async () => {
    // The roster screen renders a users.yml block for a new person; a hardcoded group name would silently make
    // nobody an admin in a company that renamed it.
    const { call, core, as } = api()
    core.applyConfig({ ...core.config, identity: { ...core.config.identity, adminGroup: 'companai-bosses' } })
    const me = await core.operators.run(as('root', 'companai-bosses'), () => call('operators.me')) as { admin_group?: string; operator: { level: string } }
    expect(me.admin_group).toBe('companai-bosses')
    expect(me.operator.level).toBe('admin')
    // A member never learns it: naming that group is exactly what a forged identity header would want to say.
    const theirs = await core.operators.run(as('anna'), () => call('operators.me')) as { admin_group?: string }
    expect(theirs.admin_group).toBeUndefined()
  })
})
