/**
 * The two panes of the home page — the inbox and the calendar — with a draggable splitter and snap-to-collapse.
 * When a pane gets too small it snaps into a strip, and clicking the strip restores it. Sizes persist per browser.
 */
import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'

const MIN_LEFT = 180, MIN_RIGHT = 180
interface Saved { leftPx: number; leftCollapsed: boolean; calCollapsed: boolean }
const DEFAULTS: Saved = { leftPx: Math.round(window.innerWidth * 0.52), leftCollapsed: false, calCollapsed: false }

function load(): Saved { try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem('companai.layout.v3') ?? '{}') } } catch { return DEFAULTS } }

export function useLayout() {
  const [st, setSt] = useState<Saved>(load)
  const rootRef = useRef<HTMLDivElement>(null)
  const drag = useRef<{ startX: number; startPx: number } | null>(null)
  const save = useCallback((patch: Partial<Saved>) => setSt(s => { const n = { ...s, ...patch }; try { localStorage.setItem('companai.layout.v3', JSON.stringify(n)) } catch { /* ignore */ } return n }), [])

  useEffect(() => {
    const move = (e: MouseEvent) => {
      const d = drag.current
      if (!d) return
      e.preventDefault()
      const total = rootRef.current?.clientWidth ?? window.innerWidth
      const px = d.startPx + (e.clientX - d.startX)
      if (px < MIN_LEFT) save({ leftCollapsed: true })
      else if (total - px < MIN_RIGHT) save({ calCollapsed: true })
      else save({ leftPx: px, leftCollapsed: false, calCollapsed: false })
    }
    const up = () => { if (drag.current) { drag.current = null; document.body.style.cursor = ''; document.body.style.userSelect = '' } }
    window.addEventListener('mousemove', move); window.addEventListener('mouseup', up)
    return () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up) }
  }, [save])

  return {
    ...st, rootRef,
    startLeftDrag: (e: ReactMouseEvent) => { e.preventDefault(); drag.current = { startX: e.clientX, startPx: st.leftPx }; document.body.style.cursor = 'col-resize'; document.body.style.userSelect = 'none' },
    expandLeft: () => save({ leftCollapsed: false, leftPx: Math.max(MIN_LEFT + 60, Math.min(st.leftPx, (rootRef.current?.clientWidth ?? window.innerWidth) - MIN_RIGHT - 60)) }),
    expandCal: () => save({ calCollapsed: false, leftPx: Math.min(st.leftPx, (rootRef.current?.clientWidth ?? window.innerWidth) - MIN_RIGHT - 120) }),
  }
}
