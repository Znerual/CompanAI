/**
 * The sandbox an `Exploration policy` written as code runs in (ADR 0037).
 *
 * Two layers that fail differently. `bwrap --unshare-all` gives the child no network namespace, no writable
 * filesystem and none of this machine's home directory; `node --permission` denies it the filesystem,
 * subprocesses, workers and native addons from inside the runtime. The first closes the hole the second leaves —
 * Node's permission model says nothing about sockets — and the second closes what a bind mount cannot.
 *
 * Where the sandbox will not start, this module says so and the company refuses to run code policies. It never
 * falls back to running them here: a sandbox that degrades quietly is one nobody can reason about, and the
 * declarative policy is always still in force. On the laptop that refusal is permanent by decision rather than
 * by omission (ADR 0037); the box is where code policies run.
 *
 * One child per batch, not per candidate. A policy is asked about every candidate in one request, which is what
 * makes the isolation affordable: an execve per replay instead of one per node.
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { PolicyContext } from '@companai/domain'

/** Wall clock, memory and output, in that order of how likely each is to be what stops a runaway policy. */
export const SANDBOX_LIMITS = { timeoutMs: 10_000, heapMb: 128, outputBytes: 4 * 1024 * 1024 } as const

export type SandboxStatus = { ok: true } | { ok: false; reason: string }

export interface PolicyRequest {
  language: 'cel' | 'javascript'
  source: string
  contexts: { id: string; context: PolicyContext }[]
}

export class PolicyRefused extends Error {
  constructor(readonly reason: string, readonly at?: string) {
    super(at ? `${reason} (on candidate ${at})` : reason)
    this.name = 'PolicyRefused'
  }
}

/** The runner as it sits on disk. Bound read-only into the child; never generated, never written. */
function runnerPath(): string {
  return resolve(import.meta.dirname, 'policy-runner.mjs')
}

/**
 * Where the runner's imports come from. `cel-js` lives in the workspace root's `node_modules`, so the child is
 * given read access to that tree and to nothing else of this repository — not the store, not the workspace, not
 * a project's files.
 */
function modulesRoot(): string | undefined {
  let dir = dirname(runnerPath())
  for (let up = 0; up < 6; up++) {
    if (existsSync(resolve(dir, 'node_modules'))) return resolve(dir, 'node_modules')
    dir = dirname(dir)
  }
  return undefined
}

function bwrapArgs(node: string, runner: string, modules: string): string[] {
  const readable = [runner, modules, dirname(node)]
  const args = [
    '--unshare-all', '--die-with-parent', '--new-session',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
  ]
  // The system libraries the runtime needs, read-only. `/lib64` is absent on some layouts, so it is bound only
  // where it exists — a missing bind is a hard bwrap failure, not a warning.
  for (const dir of ['/usr', '/lib', '/lib64', '/bin']) if (existsSync(dir)) args.push('--ro-bind', dir, dir)
  for (const dir of readable) args.push('--ro-bind', dir, dir)
  args.push(
    node,
    '--permission',
    ...readable.map(dir => `--allow-fs-read=${dir}`),
    `--max-old-space-size=${SANDBOX_LIMITS.heapMb}`,
    runner,
  )
  return args
}

let cached: SandboxStatus | undefined

/**
 * Whether this machine can host a code policy, decided once by running a trivial one end to end.
 *
 * A probe rather than a capability check: what matters is that a child actually started under both layers and
 * answered, which no amount of looking at binaries and sysctls establishes.
 */
export function sandboxStatus(recheck = false): SandboxStatus {
  if (cached && !recheck) return cached
  const modules = modulesRoot()
  if (!existsSync(runnerPath())) return (cached = { ok: false, reason: `the policy runner is missing at ${runnerPath()}` })
  if (!modules) return (cached = { ok: false, reason: 'no node_modules directory to give the runner' })
  try {
    const out = run({ language: 'cel', source: '1 == 1', contexts: [{ id: 'probe', context: {} as unknown as PolicyContext }] })
    return (cached = out.length === 1 && out[0] === true ? { ok: true } : { ok: false, reason: 'the sandbox probe answered something unexpected' })
  } catch (e) {
    return (cached = { ok: false, reason: (e as Error).message })
  }
}

/**
 * Ask a policy about every candidate in one child process, and return its answers in the order they were asked.
 *
 * Every failure is the same kind of failure: the policy is refused and the caller keeps the policy in force.
 * Nothing here is retried, because a policy that timed out once will time out again on the same input, and
 * nothing is partially trusted, because a policy that answered for some candidates answered for a search that
 * does not exist.
 */
export function run(request: PolicyRequest): boolean[] {
  const runner = runnerPath()
  const modules = modulesRoot()
  if (!modules) throw new PolicyRefused('no node_modules directory to give the runner')
  let stdout: string
  try {
    stdout = execFileSync('bwrap', bwrapArgs(process.execPath, runner, modules), {
      input: JSON.stringify(request),
      timeout: SANDBOX_LIMITS.timeoutMs,
      maxBuffer: SANDBOX_LIMITS.outputBytes,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  } catch (e) {
    const err = e as NodeJS.ErrnoException & { signal?: string; stderr?: string }
    if (err.code === 'ENOENT') throw new PolicyRefused('bwrap is not installed, so no code policy can run here')
    if (err.signal === 'SIGTERM') throw new PolicyRefused(`the policy did not finish within ${SANDBOX_LIMITS.timeoutMs} ms`)
    if (err.code === 'ENOBUFS') throw new PolicyRefused(`the policy wrote more than ${SANDBOX_LIMITS.outputBytes} bytes`)
    // A non-zero exit means the child ran, so this is the policy failing rather than the machine refusing to
    // host one. The two used to read the same, which sent a reader looking at bwrap for a bug in an expression.
    const status = (err as { status?: number | null }).status
    // 2 is the runner's own code for a policy that kept working after it answered — it started something, and a
    // decision made by something still running is not a decision this company acts on.
    if (status === 2) throw new PolicyRefused('the policy was still doing something after it answered')
    if (typeof status === 'number') throw new PolicyRefused(`the policy ended without answering (exit ${status})`)
    const detail = (err.stderr ?? '').trim().split('\n').pop()
    throw new PolicyRefused(`the sandbox would not start: ${detail || err.message}`)
  }
  let answer: { ok: boolean; results?: { id: string; value: boolean }[]; error?: string; at?: string }
  try {
    answer = JSON.parse(stdout) as typeof answer
  } catch {
    throw new PolicyRefused('the policy did not answer with JSON')
  }
  if (!answer.ok) throw new PolicyRefused(answer.error ?? 'the policy failed', answer.at)
  const results = answer.results ?? []
  if (results.length !== request.contexts.length) throw new PolicyRefused('the policy answered for a different number of candidates than it was asked about')
  return results.map(r => r.value)
}
