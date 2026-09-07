/**
 * Documents — reading PDFs for the personas.
 *
 * The harness reads raster images natively (`read_image`, attachment store, image-capable routes) but knows nothing about
 * PDFs. `companai_read_pdf` closes that gap with the host's poppler tools: the text layer of a page range (pdftotext, layout
 * kept) and, when asked or when a page has no text, the pages rendered to PNG (pdftoppm) and attached as images the model
 * can look at. Rendering is capped per call (pages, dpi) because every attached image costs request budget; the tool tells
 * the model how to page on. Reads only; nothing is written outside the harness's attachment store.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { AttachmentStore, ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'

export const PDF_RENDER_MAX_PAGES = 4
export const PDF_RENDER_DPI = 110
const TEXT_MAX_CHARS = 24_000

interface PageImage { page: number; attachmentId: string; mediaType: ImageMediaType; bytes: number; width: number; height: number; name: string; originalDimensions?: { width: number; height: number } }
interface PdfReadValue { path: string; pages_total: number; pages: number[]; mode: 'text' | 'render' | 'auto'; text: string; text_pages: number[]; images: PageImage[]; notes: string[] }

export class Documents {
  constructor(private readonly ctx: Context) {}

  private store(): AttachmentStore | undefined { return (this.ctx as unknown as { get(name: string): unknown }).get('attachments') as AttachmentStore | undefined }

  /** `pdfinfo` page count; throws a readable error when the file is not a PDF or poppler is missing. */
  pageCount(file: string): { pages: number; title?: string } {
    const out = execFileSync('pdfinfo', [file], { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] })
    const pages = Number(/^Pages:\s+(\d+)/m.exec(out)?.[1] ?? 0)
    const title = /^Title:\s+(.+)$/m.exec(out)?.[1]?.trim()
    if (!pages) throw new Error(`${file}: pdfinfo found no pages`)
    return { pages, ...(title ? { title } : {}) }
  }

  pageText(file: string, first: number, last: number): string {
    return execFileSync('pdftotext', ['-layout', '-f', String(first), '-l', String(last), file, '-'], { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 })
  }

  /** Render pages to PNG files in a temp dir; returns them in page order. Caller removes the dir. */
  renderPages(file: string, first: number, last: number, dpi = PDF_RENDER_DPI): { dir: string; files: { page: number; path: string }[] } {
    const dir = mkdtempSync(join(tmpdir(), 'companai-pdf-'))
    execFileSync('pdftoppm', ['-r', String(dpi), '-f', String(first), '-l', String(last), '-png', file, join(dir, 'p')], { timeout: 120_000, stdio: ['ignore', 'pipe', 'ignore'] })
    const files = readdirSync(dir).filter(n => n.endsWith('.png')).map(n => ({ page: Number(/-(\d+)\.png$/.exec(n)?.[1] ?? 0), path: join(dir, n) })).sort((a, b) => a.page - b.page)
    return { dir, files }
  }

  /** Parse "3", "2-5", "1,4" into page numbers inside [1, total]. */
  static parsePages(spec: string | undefined, total: number, fallback: number[]): number[] {
    if (!spec) return fallback
    const out = new Set<number>()
    for (const part of spec.split(',')) {
      const m = /^\s*(\d+)\s*(?:-\s*(\d+))?\s*$/.exec(part)
      if (!m) continue
      const a = Number(m[1]); const b = m[2] ? Number(m[2]) : a
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) if (i >= 1 && i <= total) out.add(i)
    }
    return out.size ? [...out].sort((x, y) => x - y) : fallback
  }

  async read(path: string, opts: { pages?: string; mode?: 'text' | 'render' | 'auto' }): Promise<PdfReadValue> {
    const file = resolve(path.startsWith('~') ? join(process.env.HOME ?? '', path.slice(1)) : path)
    statSync(file)
    const info = this.pageCount(file)
    const mode = opts.mode ?? 'auto'
    const requested = Documents.parsePages(opts.pages, info.pages, [1, 2, 3, 4].filter(n => n <= info.pages))
    const notes: string[] = []
    if (info.title) notes.push(`title: ${info.title}`)
    const value: PdfReadValue = { path: file, pages_total: info.pages, pages: requested, mode, text: '', text_pages: [], images: [], notes }
    // Text layer, page by page so scanned pages can be told apart.
    const textParts: string[] = []
    const emptyPages: number[] = []
    if (mode !== 'render') {
      for (const pg of requested) {
        const t = this.pageText(file, pg, pg).trim()
        if (t.length < 20) emptyPages.push(pg)
        else { textParts.push(`--- page ${pg} ---\n${t}`); value.text_pages.push(pg) }
      }
      const joined = textParts.join('\n\n')
      value.text = joined.length > TEXT_MAX_CHARS ? `${joined.slice(0, TEXT_MAX_CHARS)}\n… [${joined.length - TEXT_MAX_CHARS} more characters; ask for fewer pages]` : joined
      if (emptyPages.length) notes.push(`no text layer on page${emptyPages.length === 1 ? '' : 's'} ${emptyPages.join(', ')}`)
    }
    // Rendering: all requested pages in render mode, the empty ones in auto mode; capped per call.
    const toRender = mode === 'render' ? requested : mode === 'auto' ? emptyPages : []
    if (toRender.length) {
      const store = this.store()
      if (!store) notes.push(`${toRender.length} page(s) would be rendered but this host has no image attachment store; text only`)
      else {
        const pick = toRender.slice(0, PDF_RENDER_MAX_PAGES)
        if (toRender.length > pick.length) notes.push(`rendered ${pick.length} of ${toRender.length} pages (cap ${PDF_RENDER_MAX_PAGES} per call); ask again with pages=${toRender[pick.length]}-${toRender[toRender.length - 1]}`)
        for (const pg of pick) {
          const { dir, files } = this.renderPages(file, pg, pg)
          try {
            for (const f of files) {
              const data = readFileSync(f.path)
              const ref = await store.saveImage({ data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength), mediaType: 'image/png', name: `${basename(file, '.pdf')}-p${pg}.png` })
              value.images.push({ page: pg, ...refValue(ref, `p${pg}.png`) })
            }
          } finally { rmSync(dir, { recursive: true, force: true }) }
        }
      }
    }
    return value
  }

  /**
   * Rasterise a vector or exotic image (SVG, EPS/PS, a PDF page, TIFF, WMF, BMP, …) to PNG with ImageMagick so an image-capable
   * model can look at it. Raster PNG/JPEG/WebP/GIF need no conversion: the harness `read_image` reads them directly.
   */
  rasterise(path: string, opts: { width?: number; page?: number } = {}): Buffer {
    const file = resolve(path.startsWith('~') ? join(process.env.HOME ?? '', path.slice(1)) : path)
    statSync(file)
    const ext = file.toLowerCase().split('.').pop() ?? ''
    const src = ext === 'pdf' ? `${file}[${Math.max(0, (opts.page ?? 1) - 1)}]` : file
    const args = ['-density', ext === 'svg' ? '150' : '130', '-background', 'white', src, '-flatten', ...(opts.width ? ['-resize', `${Math.min(4096, Math.max(64, opts.width))}x`] : ['-resize', '2000x2000>']), 'png:-']
    return execFileSync('convert', args, { timeout: 120_000, maxBuffer: 128 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
  }

  /** Download a file into the project's Data/raw (reads elsewhere are free; writes stay inside the project folder). */
  async download(url: string, root: string, filename?: string): Promise<{ path: string; bytes: number; content_type: string }> {
    const u = new URL(url)
    if (!/^https?:$/.test(u.protocol)) throw new Error('only http(s) URLs can be downloaded')
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 120_000)
    try {
      const res = await fetch(u, { signal: ctl.signal, redirect: 'follow', headers: { 'user-agent': 'CompanAI/1.0 (+research download)' } })
      if (!res.ok) throw new Error(`download failed: HTTP ${res.status} ${res.statusText}`)
      const type = res.headers.get('content-type') ?? 'application/octet-stream'
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.byteLength > 50 * 1024 * 1024) throw new Error('download refused: larger than 50 MB')
      const fromUrl = basename(u.pathname) || 'download'
      const guessed = filename ?? (fromUrl.includes('.') ? fromUrl : `${fromUrl}${/pdf/.test(type) ? '.pdf' : /png/.test(type) ? '.png' : /jpe?g/.test(type) ? '.jpg' : /svg/.test(type) ? '.svg' : /html/.test(type) ? '.html' : ''}`)
      const safe = guessed.replace(/[^A-Za-z0-9._ -]+/g, '_').replace(/^\.+/, '').slice(0, 120) || 'download'
      const dir = join(root, 'Data', 'raw')
      const { mkdirSync, writeFileSync } = await import('node:fs')
      mkdirSync(dir, { recursive: true })
      const path = join(dir, safe)
      writeFileSync(path, buf)
      return { path, bytes: buf.byteLength, content_type: type }
    } finally { clearTimeout(timer) }
  }

  /**
   * The model-facing tools; available to every persona, meeting participant, worker and juror. `projectRoot` enables the
   * download tool (files land in the project's Data/raw); jurors get the read tools only.
   */
  tools(opts: { projectRoot?: string } = {}): ToolDefinition[] {
    const self = this
    const imageValue = refValue
    const renderImageTool = defineTool({
      name: 'companai_render_image',
      description: 'Look at a vector or non-web image: SVG, EPS/PS, a single PDF page (page=), TIFF, WMF, BMP and similar are rasterised to PNG and attached so you can see the figure. For PNG/JPEG/WebP/GIF use read_image directly. Requires an image-capable model.',
      parameters: { path: { type: 'string', required: true, description: 'Absolute path (~ allowed).' }, page: { type: 'integer', description: 'PDF page (1-based) when the file is a PDF; default 1.' }, width: { type: 'integer', description: 'Target width in pixels (64–4096); default keeps the natural size up to 2000 px.' } },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { path: { type: 'string', required: true }, image: { type: 'object', additionalProperties: false, required: true, properties: { attachmentId: { type: 'string', required: true }, mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], required: true }, bytes: { type: 'integer', required: true }, width: { type: 'integer', required: true }, height: { type: 'integer', required: true }, name: { type: 'string', required: true }, originalDimensions: { type: 'object', additionalProperties: false, properties: { width: { type: 'integer', required: true }, height: { type: 'integer', required: true } } } } } } },
        render: (_a, v: { path: string; image: Omit<PageImage, 'page'> }): ContentBlock[] => [
          { type: 'text', text: `<path>${v.path}</path>\n<type>image (rasterised)</type>\n<content>\n${v.image.mediaType}, ${v.image.width}x${v.image.height} px, ${v.image.bytes} bytes${v.image.originalDimensions ? ` (downscaled from ${v.image.originalDimensions.width}x${v.image.originalDimensions.height})` : ''}\n</content>` },
          { type: 'image', attachment: refFromValue(v.image) },
        ],
      },
      async execute(args) {
        const store = self.store()
        if (!store) throw new Error('this host has no image attachment store; images cannot be shown to the model')
        const png = self.rasterise(args.path, { ...(args.width ? { width: args.width } : {}), ...(args.page ? { page: args.page } : {}) })
        const name = `${basename(args.path).replace(/\.[^.]+$/, '')}.png`
        // The store may re-encode (e.g. to JPEG) and downscale; the returned reference is what the model request must carry.
        const ref = await store.saveImage({ data: new Uint8Array(png.buffer, png.byteOffset, png.byteLength), mediaType: 'image/png', name })
        return { path: args.path, image: imageValue(ref, name) }
      },
    })
    const downloadTool = opts.projectRoot ? [defineTool({
      name: 'companai_download',
      description: 'Download a file (a publication PDF, a dataset, an image) from an http(s) URL into the project folder under Data/raw and return its path. Then read it with companai_read_pdf, read_image or companai_render_image. Max 50 MB.',
      parameters: { url: { type: 'string', required: true }, filename: { type: 'string', description: 'File name to save as; default from the URL.' } },
      output: { schema: { type: 'object', additionalProperties: false, properties: { path: { type: 'string', required: true }, bytes: { type: 'integer', required: true }, content_type: { type: 'string', required: true } } }, render: (_a, v) => [{ type: 'text', text: `Saved ${v.bytes} bytes (${v.content_type}) to ${v.path}.` }] },
      async execute(args) { return self.download(args.url, opts.projectRoot!, args.filename) },
    })] : []
    return [defineTool({
      name: 'companai_read_pdf',
      description: `Read a PDF: the text of a page range (default pages 1-${PDF_RENDER_MAX_PAGES}) with page markers, and the pages as images when you need the figures, tables or a scanned page (mode=render), or automatically for pages without a text layer (mode=auto, the default). Rendering is capped at ${PDF_RENDER_MAX_PAGES} pages per call at ${PDF_RENDER_DPI} dpi; call again with pages="5-8" to continue. Requires an image-capable model for the images; text works everywhere.`,
      parameters: {
        path: { type: 'string', required: true, description: 'Absolute path of the PDF (~ allowed).' },
        pages: { type: 'string', description: 'Page selection like "1-3" or "2,5". Default: the first four pages.' },
        mode: { type: 'string', enum: ['text', 'render', 'auto'], description: 'text = text layer only; render = pages as images; auto = text, images for pages without text.' },
      },
      output: {
        schema: {
          type: 'object', additionalProperties: false,
          properties: {
            path: { type: 'string', required: true }, pages_total: { type: 'integer', required: true }, pages: { type: 'array', items: { type: 'integer' }, required: true }, mode: { type: 'string', required: true },
            text: { type: 'string', required: true }, text_pages: { type: 'array', items: { type: 'integer' }, required: true }, notes: { type: 'array', items: { type: 'string' }, required: true },
            images: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: { page: { type: 'integer', required: true }, attachmentId: { type: 'string', required: true }, mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], required: true }, bytes: { type: 'integer', required: true }, width: { type: 'integer', required: true }, height: { type: 'integer', required: true }, name: { type: 'string', required: true }, originalDimensions: { type: 'object', additionalProperties: false, properties: { width: { type: 'integer', required: true }, height: { type: 'integer', required: true } } } } } },
          },
        },
        render: (_a, v: PdfReadValue): ContentBlock[] => [
          { type: 'text', text: `<path>${v.path}</path>\n<pdf pages="${v.pages_total}" read="${v.pages.join(',')}" mode="${v.mode}">\n${v.notes.length ? `${v.notes.map(n => `note: ${n}`).join('\n')}\n` : ''}${v.text || (v.mode === 'render' ? '(text layer not requested in render mode; the pages are attached as images)' : v.images.length ? '(no text layer on the requested pages; see the attached page images)' : '(no text)')}\n</pdf>${v.images.length ? `\n${v.images.length} page image${v.images.length === 1 ? '' : 's'} attached: ${v.images.map(i => `page ${i.page}`).join(', ')}.` : ''}` },
          ...v.images.map((i): ContentBlock => ({ type: 'image', attachment: refFromValue(i) })),
        ],
      },
      async execute(args) {
        try { return await self.read(args.path, { ...(args.pages ? { pages: args.pages } : {}), ...(args.mode ? { mode: args.mode as 'text' | 'render' | 'auto' } : {}) }) } catch (e) {
          const msg = e instanceof Error ? e.message : String(e)
          throw new Error(/ENOENT/.test(msg) && !/pdfinfo|pdftotext|pdftoppm/.test(msg) ? `cannot read "${args.path}": file not found` : /pdfinfo|pdftotext|pdftoppm/.test(msg) && /ENOENT/.test(msg) ? 'PDF tools (poppler: pdfinfo, pdftotext, pdftoppm) are not installed on this host' : msg)
        }
      },
    }), renderImageTool, ...downloadTool]
  }
}

/** The stored reference as canonical tool-output JSON: exactly the fields the store verifies on read (type, bytes, size). */
function refValue(ref: ImageAttachmentRef, fallbackName: string): Omit<PageImage, 'page'> {
  return { attachmentId: String(ref.attachmentId), mediaType: ref.mediaType, bytes: ref.bytes, width: ref.width, height: ref.height, name: ref.name ?? fallbackName, ...(ref.originalDimensions ? { originalDimensions: { ...ref.originalDimensions } } : {}) }
}
function refFromValue(i: Omit<PageImage, 'page'>): ImageAttachmentRef {
  return { attachmentId: AttachmentId(i.attachmentId), mediaType: i.mediaType, bytes: i.bytes, width: i.width, height: i.height, name: i.name, ...(i.originalDimensions ? { originalDimensions: { ...i.originalDimensions } } : {}) } as ImageAttachmentRef
}
