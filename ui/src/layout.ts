/**
 * Resizable panes with snap-to-collapse. Drag the splitters; when a pane gets too small it snaps into a strip,
 * and clicking the strip restores it. Sizes persist per browser.
 */
import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'

const MIN_LEFT = 180, MIN_RIGHT = 180, MIN_INBOX = 70, MIN_OPS = 120
interface Saved { leftPx: number; inboxPx: number; leftCollapsed: boolean; calCollapsed: boolean; inboxCollapsed: boolean; opsCollapsed: boolean }
const DEFAULTS: Saved = { leftPx: Math.round(window.innerWidth * 0.52), inboxPx: 220, leftCollapsed: false, calCollapsed: false, inboxCollapsed: false, opsCollapsed: false }

function load(): Saved { try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem('companai.layout.v2') ?? '{}') } } catch { return DEFAULTS } }

export function useLayout() {
  const [st, setSt] = useState<Saved>(load)
  const rootRef = useRef<HTMLDivElement>(null)
  const leftRef = useRef<HTMLElement>(null)
  const drag = useRef<{ kind: 'left' | 'inbox'; startX: number; startY: number; startPx: number } | null>(null)
  const save = useCallback((patch: Partial<Saved>) => setSt(s => { const n = { ...s, ...patch }; try { localStorage.setItem('companai.layout.v2', JSON.stringify(n)) } catch { /* ignore */ } return n }), [])

  useEffect(() => {
    const move = (e: MouseEvent) => {
      const d = drag.current
      if (!d) return
      e.preventDefault()
      if (d.kind === 'left') {
        const total = rootRef.current?.clientWidth ?? window.innerWidth
        const px = d.startPx + (e.clientX - d.startX)
        if (px < MIN_LEFT) save({ leftCollapsed: true })
        else if (total - px < MIN_RIGHT) save({ calCollapsed: true })
        else save({ leftPx: px, leftCollapsed: false, calCollapsed: false })
      } else {
        const total = leftRef.current?.clientHeight ?? window.innerHeight
        const px = d.startPx + (e.clientY - d.startY)
        if (px < MIN_INBOX) save({ inboxCollapsed: true })
        else if (total - px < MIN_OPS) save({ opsCollapsed: true })
        else save({ inboxPx: px, inboxCollapsed: false, opsCollapsed: false })
      }
    }
    const up = () => { if (drag.current) { drag.current = null; document.body.style.cursor = ''; document.body.style.userSelect = '' } }
    window.addEventListener('mousemove', move); window.addEventListener('mouseup', up)
    return () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up) }
  }, [save])

  const begin = (kind: 'left' | 'inbox', startPx: number) => (e: ReactMouseEvent) => { e.preventDefault(); drag.current = { kind, startX: e.clientX, startY: e.clientY, startPx }; document.body.style.cursor = kind === 'left' ? 'col-resize' : 'row-resize'; document.body.style.userSelect = 'none' }

  return {
    ...st, rootRef, leftRef,
    startLeftDrag: begin('left', st.leftPx),
    startInboxDrag: begin('inbox', st.inboxPx),
    expandLeft: () => save({ leftCollapsed: false, leftPx: Math.max(MIN_LEFT + 60, Math.min(st.leftPx, (rootRef.current?.clientWidth ?? window.innerWidth) - MIN_RIGHT - 60)) }),
    expandCal: () => save({ calCollapsed: false, leftPx: Math.min(st.leftPx, (rootRef.current?.clientWidth ?? window.innerWidth) - MIN_RIGHT - 120) }),
    expandInbox: () => save({ inboxCollapsed: false, inboxPx: Math.max(MIN_INBOX + 80, st.inboxPx) }),
    expandOps: () => save({ opsCollapsed: false, inboxPx: Math.min(st.inboxPx, (leftRef.current?.clientHeight ?? window.innerHeight) - MIN_OPS - 120) }),
  }
}
