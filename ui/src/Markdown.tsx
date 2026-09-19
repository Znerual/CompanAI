import { memo, useEffect, useId, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import mermaid from 'mermaid'

mermaid.initialize({ startOnLoad: false, theme: 'neutral', securityLevel: 'loose' })

export function Mermaid({ chart }: { chart: string }) {
  const [svg, setSvg] = useState('')
  const [err, setErr] = useState('')
  const id = useId().replace(/[^a-zA-Z0-9]/g, '')
  useEffect(() => {
    let alive = true
    mermaid.render(`m${id}`, chart).then(r => { if (alive) { setSvg(r.svg); setErr('') } }).catch(e => { if (alive) { setSvg(''); setErr(String(e)) } })
    return () => { alive = false }
  }, [chart, id])
  if (err) return <pre className="mono small">{chart}</pre>
  if (!svg) return <div className="muted small">rendering diagram…</div>
  return <div className="mermaid" dangerouslySetInnerHTML={{ __html: svg }} />
}

/** Markdown with mermaid fences rendered as diagrams. Memoised: remark runs once per distinct text, not per parent render. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const parts: { kind: 'md' | 'mermaid'; body: string }[] = []
  const re = /```mermaid\s*\n([\s\S]*?)```/g
  let last = 0
  let m: RegExpExecArray | null
  const s = text ?? ''
  while ((m = re.exec(s)) !== null) {
    if (m.index > last) parts.push({ kind: 'md', body: s.slice(last, m.index) })
    parts.push({ kind: 'mermaid', body: m[1] ?? '' })
    last = m.index + m[0].length
  }
  if (last < s.length) parts.push({ kind: 'md', body: s.slice(last) })
  return <div className="markdown">{parts.map((p, i) => p.kind === 'mermaid' ? <Mermaid key={i} chart={p.body} /> : <ReactMarkdown key={i} remarkPlugins={[remarkGfm]}>{p.body}</ReactMarkdown>)}</div>
})

/** `art_…` ids inside a body become links that read as the artefact's title, so a reference means something without a lookup. */
export function linkifyArtefacts(text: string, refs: { id: string; title: string }[] | undefined): string {
  if (!refs?.length) return text
  const titles = new Map(refs.map(r => [r.id, r.title]))
  // Not inside an existing link or a code span: those are the author's own and stay as written.
  return text.replace(/(`[^`\n]*`)|(\]\([^)]*\))|\b(art_[0-9a-f]{6,})\b/g, (m, code, link, id) => code || link ? m : titles.has(id) ? `[${titles.get(id)!.replace(/[\[\]]/g, '')}](#/artefact/${id} "${id}")` : m)
}

export function ArtefactBody({ kind, content, refs }: { kind: string; content: string; refs?: { id: string; title: string }[] }) {
  if (kind === 'mermaid') {
    const inner = /```mermaid\s*\n([\s\S]*?)```/.exec(content)?.[1] ?? content
    return <Mermaid chart={inner} />
  }
  if (kind === 'image') return <img src={content.startsWith('data:') ? content : `data:image/png;base64,${content}`} alt="artefact" style={{ maxWidth: '100%' }} />
  if (kind === 'json' || kind === 'text' || kind === 'diff') return <pre className="mono small wrap">{content}</pre>
  if (kind === 'html') return <iframe title="artefact" sandbox="" srcDoc={content} style={{ width: '100%', height: 480, border: '1px solid var(--line)', borderRadius: 8 }} />
  return <Markdown text={linkifyArtefacts(content, refs)} />
}
