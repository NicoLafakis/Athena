import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { StringDecoder } from 'node:string_decoder'
import { z } from 'zod'
import type { ToolDefinition, ToolOutput } from '../engine/types.js'
import { revalidateToolPath, resolveToolPath } from './files.js'

const ReadInput = z.object({
  file_path: z.string(),
  offset: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).optional(),
  column: z.number().int().min(1).optional(),
})
const DEFAULT_LIMIT = 120
const OUTPUT_BYTES = 12 * 1024
const MAX_SCAN_BYTES = 10_000_000
const CHUNK_BYTES = 64 * 1024
const PAYLOAD_BYTES = OUTPUT_BYTES - 128 // bounded room for the continuation and its newline

function sameVersion(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

class Page {
  private readonly rows: string[] = []
  private bytes = 0
  private line = 1
  private codePoint = 1
  private fragment = ''
  private fragmentBytes = 0
  private afterCr = false
  private touched = false
  private next = ''
  private error: string | undefined
  private cursorBytes = 0
  private cursorLineEnds = false

  constructor(
    private readonly offset: number,
    private readonly limit: number,
    private readonly column: number,
  ) {}

  get done() { return Boolean(this.next || this.error) }

  get hasUsableCursor(): boolean { return this.cursorLineEnds || this.cursorBytes >= PAYLOAD_BYTES }

  addCursorPreview(text: string): void {
    if (!this.next || this.hasUsableCursor) return
    this.cursorLineEnds = /[\r\n]/.test(text)
    this.cursorBytes += Buffer.byteLength(text)
  }

  markScanBoundary(): void {
    if (this.next && !this.hasUsableCursor) this.next = 'scan limit reached; continuation is not guaranteed near the scanned boundary'
  }

  append(text: string): void {
    let index = 0
    for (const char of text) {
      if (this.done) break
      const start = index
      index += char.length
      if (this.afterCr && char === '\n') {
        this.afterCr = false
        continue
      }
      this.afterCr = char === '\r'
      if (this.rows.length >= this.limit) {
        this.next = 'next offset=' + this.line
        this.addCursorPreview(text.slice(start))
        break
      }
      if (char === '\n' || char === '\r') {
        this.finishLine()
        continue
      }
      this.touched = true
      if (this.line >= this.offset && (this.line !== this.offset || this.codePoint >= this.column)) {
        const charBytes = Buffer.byteLength(char)
        if (this.bytes + this.prefix().length + this.fragmentBytes + charBytes > PAYLOAD_BYTES) {
          if (this.rows.length > 0) this.next = 'next offset=' + this.line
          else {
            this.addRow()
            this.next = 'next offset=' + this.line + ' column=' + this.codePoint
          }
          if (this.rows.length > 0 && !this.next.includes(' column=')) this.cursorBytes = this.fragmentBytes
          this.addCursorPreview(text.slice(start))
          break
        }
        this.fragment += char
        this.fragmentBytes += charBytes
      }
      this.codePoint++
    }
  }

  private prefix(): string { return String(this.line).padStart(6, ' ') + '\t' }

  private addRow(): void {
    const prefix = this.prefix()
    this.rows.push(prefix + this.fragment)
    this.bytes += prefix.length + this.fragmentBytes + 1
  }

  private finishLine(): void {
    if (this.line >= this.offset) {
      if (this.line === this.offset && this.column > this.codePoint) {
        this.error = 'Requested column is past the end of that line.'
      } else if (this.bytes + this.prefix().length + this.fragmentBytes > PAYLOAD_BYTES) {
        this.next = 'next offset=' + this.line
        this.cursorLineEnds = true
      } else this.addRow()
    }
    this.line++
    this.codePoint = 1
    this.touched = false
    this.fragment = ''
    this.fragmentBytes = 0
  }

  finish(atEnd: boolean, empty: boolean): { result: ToolOutput; register: boolean } {
    if (!this.done && atEnd && this.touched) this.finishLine()
    if (!this.done && !atEnd) {
      // A page consumed by the scan ceiling has no guaranteed reachable continuation.
      if (this.rows.length === 0) this.error = 'Read scan limit reached before a complete requested line.'
      else this.next = 'scan limit reached; no continuation is available beyond the scanned range'
    }
    if (!this.done && this.rows.length === 0 && !(empty && this.offset === 1 && this.column === 1)) {
      // An explicitly empty observed range is useful to investigation callers,
      // but is not fresh evidence that authorizes edits.
      return { result: { output: '', isError: false }, register: false }
    }
    if (this.error) return { result: { output: this.error, isError: true }, register: false }
    const output = [...this.rows, ...(this.next ? ['(truncated: ' + this.next + ')'] : [])].join('\n')
    return { result: { output, isError: false }, register: true }
  }
}

export const readTool: ToolDefinition<z.infer<typeof ReadInput>> = {
  name: 'Read',
  description:
    'Read a known file or exact line range with line numbers. Default 120 lines, bounded bytes. ' +
    'Pass the reported 1-based offset and, for a long line, column to continue. ' +
    'Use Grep first only when the source location is unknown.',
  schema: ReadInput,
  readOnly: true,
  async execute(input, ctx) {
    let abs: string
    try {
      abs = resolveToolPath(ctx, input.file_path, 'read')
    } catch (error) {
      return { output: (error as Error).message, isError: true }
    }
    if (ctx.abortSignal.aborted) return { output: 'Read canceled before opening file.', isError: true }
    if (input.column !== undefined && input.limit !== undefined && input.limit !== 1) {
      return { output: 'A column continuation reads one line; omit limit or set it to 1.', isError: true }
    }

    const page = new Page(input.offset ?? 1, input.limit ?? (input.column === undefined ? DEFAULT_LIMIT : 1),
      input.column ?? 1)
    const hash = ctx.fileReadHashes ? createHash('sha256') : undefined
    const decoder = new StringDecoder('utf8')
    let readBytes = 0
    let parsedBytes = 0
    let atEnd = false
    let opened: BigIntStats
    let readResult: ReturnType<Page['finish']>
    try {
      // Do not wait for a writer before we can reject a FIFO as non-regular.
      const handle = await open(abs, process.platform === 'win32' ? 'r' : constants.O_RDONLY | constants.O_NONBLOCK)
      try {
        opened = await handle.stat({ bigint: true })
        if (!opened.isFile()) throw new Error('Not a regular file.')
        if (!sameVersion(opened, await stat(abs, { bigint: true }))) throw new Error('File changed during Read.')
        const buffer = Buffer.allocUnsafe(CHUNK_BYTES)
        while (true) {
          if (ctx.abortSignal.aborted) throw new Error('Read canceled.')
          const nearBoundary = opened.size > BigInt(MAX_SCAN_BYTES) && parsedBytes >= MAX_SCAN_BYTES - CHUNK_BYTES - PAYLOAD_BYTES - 4
          const needsDisplay = parsedBytes < MAX_SCAN_BYTES && (!page.done || (nearBoundary && !page.hasUsableCursor))
          if (!needsDisplay && !hash) break
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
          if (!bytesRead) { atEnd = true; break }
          readBytes += bytesRead
          const chunk = buffer.subarray(0, bytesRead)
          hash?.update(chunk)
          if (needsDisplay) {
            const display = chunk.subarray(0, MAX_SCAN_BYTES - parsedBytes)
            parsedBytes += display.length
            const decoded = decoder.write(display)
            if (page.done) page.addCursorPreview(decoded)
            else page.append(decoded)
          }
          // Do not continue hashing when the requested range was unreachable; it
          // cannot provide edit evidence even if the remainder of the file is read.
          if (!page.done && parsedBytes === MAX_SCAN_BYTES && BigInt(readBytes) < opened.size &&
            page.finish(false, false).result.isError) break
        }
        const displayEof = (atEnd && parsedBytes === readBytes) ||
          (BigInt(parsedBytes) === opened.size && parsedBytes === readBytes)
        if (displayEof && !page.done) page.append(decoder.end())
        if (!displayEof && opened.size > BigInt(MAX_SCAN_BYTES) &&
          parsedBytes >= MAX_SCAN_BYTES - PAYLOAD_BYTES - 4) page.markScanBoundary()
        readResult = page.finish(displayEof, opened.size === 0n)
        if (ctx.abortSignal.aborted) throw new Error('Read canceled.')
        if (!sameVersion(opened, await handle.stat({ bigint: true })) ||
          (hash && readResult.register && !atEnd)) {
          throw new Error('File changed or its edit fingerprint could not be completed during Read.')
        }
        // Virtual files can yield bytes while reporting a different size.
        // Display the excerpt, but do not register fresh edit evidence for it.
        if (BigInt(readBytes) > opened.size || (atEnd && BigInt(readBytes) !== opened.size)) readResult.register = false
      } finally {
        await handle.close()
      }
      revalidateToolPath(ctx, abs, 'read')
      if (!sameVersion(opened, await stat(abs, { bigint: true }))) throw new Error('File changed during Read.')
      if (ctx.abortSignal.aborted) throw new Error('Read canceled.')
      if (readResult.register) {
        if (hash) ctx.fileReadHashes?.set(abs, hash.digest('hex'))
        ctx.fileReadRegistry.add(abs)
      }
      return readResult.result
    } catch (error) {
      const err = error as NodeJS.ErrnoException
      if (err.code === 'ENOENT' && readBytes === 0) {
        return { output: 'File not found: ' + abs, isError: true }
      }
      return { output: 'Cannot read ' + abs + ': ' + err.message, isError: true }
    }
  },
}
