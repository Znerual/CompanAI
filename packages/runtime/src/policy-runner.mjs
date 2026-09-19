/**
 * The program on the other side of ADR 0037's wall.
 *
 * It is started by `sandbox.ts` inside `bwrap --unshare-all` with `node --permission`, reads one JSON request on
 * stdin, writes one JSON response on stdout and exits. It never writes a file, opens a socket or starts a
 * process — not because it declines to, but because nothing it could call is reachable from where it runs.
 *
 * Deliberately plain JavaScript and deliberately outside the TypeScript build: what is bound read-only into the
 * sandbox is this file as it is on disk, so what runs is what a reader can see rather than whatever a build step
 * produced from it.
 *
 * Request:  { language: 'cel' | 'javascript', source: string, contexts: [{ id, context }] }
 * Response: { ok: true, results: [{ id, value: boolean }] } | { ok: false, error: string, at?: id }
 */

/**
 * What a policy must not simply find lying around, closed off before any policy source is compiled.
 *
 * None of this is the security boundary — `bwrap` and `--permission` are, and they were measured. It is here
 * because the boundary is about what a policy can reach and this is about what it can see: the parent's
 * environment holds credentials that have no business being read by a decision about fan-out, and a policy that
 * calls `process.exit` kills the run in a way that looks like a sandbox failure rather than a bad policy.
 */
let answered = false

/** One answer per child, ever. A second write would hand the parent two JSON documents on one pipe. */
function answer(payload) {
  if (answered) return
  answered = true
  process.stdout.write(JSON.stringify(payload))
}

function shutTheDoors() {
  for (const key of Object.keys(process.env)) delete process.env[key]
  // A policy that throws asynchronously used to take the whole child down, and the parent then reported a
  // sandbox that would not start — blaming the machine for what the policy did.
  //
  // After an answer is out there is nothing useful left to say on the pipe, so the child exits 2 instead. That
  // is the case of a policy that kept working after returning: it started something, the answer was already
  // sent, and the parent refuses the policy rather than trusting a decision made by something still running.
  const die = reason => {
    const text = reason?.message ?? String(reason)
    if (answered) {
      // stdout already carries the answer and must stay one JSON document, so the reason goes to stderr. It used
      // to be dropped entirely, which left the parent reporting "still doing something" with no idea what.
      process.stderr.write(`policy kept working after answering: ${text}\n`)
      process.exit(2)
    }
    answer({ ok: false, error: `the policy failed: ${text}` })
    process.exit(0)
  }
  process.on('uncaughtException', die)
  process.on('unhandledRejection', die)
}

/**
 * A JavaScript policy is a function body over `context`; it returns whether to stop this candidate.
 *
 * `process`, `fetch` and `require` are shadowed as parameters rather than deleted, so a policy naming one gets
 * `undefined` instead of the real thing and the failure reads as what it is.
 */
function compileJavascript(source) {
  // eslint-disable-next-line no-new-func -- the sandbox is the boundary; see ADR 0037.
  const fn = new Function('context', 'process', 'fetch', 'require', 'module', `"use strict";\n${source}`)
  return context => {
    const value = fn(context, undefined, undefined, undefined, undefined)
    if (typeof value !== 'boolean') throw new Error(`a policy must return a boolean, got ${typeof value}`)
    return value
  }
}

async function compileCel(source) {
  const { evaluate, parse } = await import('cel-js')
  const parsed = parse(source)
  if (!parsed.isSuccess) throw new Error(`the expression does not parse`)
  return context => {
    const value = evaluate(parsed.cst, context)
    if (typeof value !== 'boolean') throw new Error(`an expression must produce a boolean, got ${typeof value}`)
    return value
  }
}

async function main() {
  shutTheDoors()
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  let request
  try {
    request = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    answer({ ok: false, error: 'the request was not JSON' })
    return
  }

  let decide
  try {
    decide = request.language === 'cel' ? await compileCel(request.source) : compileJavascript(request.source)
  } catch (e) {
    answer({ ok: false, error: `${request.language} policy did not compile: ${e.message}` })
    return
  }

  const results = []
  for (const { id, context } of request.contexts ?? []) {
    try {
      results.push({ id, value: decide(context) })
    } catch (e) {
      // One candidate the policy cannot answer for makes the whole policy unusable: a replay that silently kept
      // the candidates it choked on would report a saving belonging to a policy nobody wrote.
      answer({ ok: false, error: e.message, at: id })
      return
    }
  }
  answer({ ok: true, results })
}

await main()
