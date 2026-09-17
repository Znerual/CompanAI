/**
 * Which build answered — the one fact a `Trace` could not otherwise recover.
 *
 * The tool schemas a call offered are already kept whole (`tools_hash` interns them), but a schema is not an
 * implementation: two builds can offer identical tools and do different things with them, and a company that
 * wants to repeat its own run a year later needs to know which of its own versions it is repeating. A commit is
 * the smallest honest answer, and this repository is the code, so the commit is read from it rather than copied
 * into the corpus.
 *
 * A tree with uncommitted changes says so. Pretending a dirty build is its last commit is the one failure mode
 * worth guarding against: it makes a Trace claim a state of the code that never produced it.
 *
 * @module @companai/runtime/codeversion
 */
import { execFileSync } from 'node:child_process'

let resolved: string | undefined | null = null

function read(): string | undefined {
  // Set by whatever built this, where something did. A packaged deployment has no `.git` to ask.
  const declared = process.env['COMPANAI_CODE_VERSION']?.trim()
  if (declared) return declared
  try {
    const options = { cwd: import.meta.dirname, encoding: 'utf8' as const, stdio: ['ignore', 'pipe', 'ignore'] as ('ignore' | 'pipe')[], timeout: 2_000 }
    const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], options).trim()
    if (!commit) return undefined
    const dirty = execFileSync('git', ['status', '--porcelain'], options).trim().length > 0
    return dirty ? `${commit}-dirty` : commit
  } catch {
    return undefined
  }
}

/** The build's version, read once per process. `undefined` where nothing can say. */
export function codeVersion(): string | undefined {
  if (resolved === null) resolved = read()
  return resolved
}
