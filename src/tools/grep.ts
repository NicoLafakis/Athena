import { spawn } from 'node:child_process'
import { rgPath } from '@vscode/ripgrep'
import { z } from 'zod'
import type { ToolDefinition, ToolOutput } from '../engine/types.js'
import { resolveToolPath } from './files.js'

const GrepInput = z.object({
  pattern: z.string(),
  path: z.string().optional(),
  glob: z.string().optional(),
  case_insensitive: z.boolean().optional(),
})
const OUTPUT_BYTES = 12 * 1024
const NOTICE = '(truncated: narrow Grep with a path, glob, or more specific pattern)'
const BODY_BYTES = OUTPUT_BYTES - Buffer.byteLength(NOTICE) - 1
const ERROR_BYTES = 2048

function formatMatchPath(path: string): string {
  // Windows filenames forbid control characters. On POSIX, make a path with a
  // newline a single display record; JSON quoting also disambiguates backslashes.
  return /[\r\n]/.test(path) ? JSON.stringify(path) : path
}

/** Accept complete byte records, not independently decoded chunks. Once full,
 * drain stdout without retaining more; ripgrep's final exit still wins. */
class MatchOutput {
  private readonly rows: string[] = []
  private readonly pieces: Buffer[] = []
  private bytes = 0
  private pending = 0
  private truncated = false
  private inPath = true

  append(chunk: Buffer): void {
    let cursor = 0
    while (!this.truncated && cursor < chunk.length) {
      const separator = this.inPath ? chunk.indexOf(0, cursor) : -1
      const next = this.inPath ? (separator < 0 ? -1 : chunk.indexOf(10, separator + 1)) : chunk.indexOf(10, cursor)
      if (separator >= 0) this.inPath = false
      const end = next === -1 ? chunk.length : next
      const part = chunk.subarray(cursor, end)
      if (this.pending + part.length > BODY_BYTES + 1) {
        const prefix = part.subarray(0, BODY_BYTES + 1 - this.pending)
        this.keepCoordinates(Buffer.concat([...this.pieces, prefix]).toString('utf8'))
        this.truncated = true
        this.pieces.length = 0
        break
      }
      if (part.length) {
        this.pieces.push(part)
        this.pending += part.length
      }
      if (next === -1) break
      this.finishRow()
      this.inPath = true
      cursor = end + 1
    }
  }

  private finishRow(): void {
    if (!this.pending) return
    const raw = Buffer.concat(this.pieces, this.pending).toString('utf8').replace(/\r$/, '')
    const separator = raw.indexOf('\0')
    if (separator < 0) { this.truncated = true; return }
    const row = formatMatchPath(raw.slice(0, separator)) + ':' + raw.slice(separator + 1)
    this.pending = 0
    this.pieces.length = 0
    // Decoding malformed source bytes can expand them into U+FFFD. Check the
    // complete rendered record plus its separator before keeping any of it.
    const rowBytes = Buffer.byteLength(row) + 1
    if (this.bytes + rowBytes > BODY_BYTES) {
      if (rowBytes > BODY_BYTES) this.keepCoordinates(raw)
      this.truncated = true
      return
    }
    this.rows.push(row)
    this.bytes += rowBytes
  }

  private keepCoordinates(raw: string): void {
    // ripgrep gives us an unambiguous NUL separator even when a path has colons.
    const separator = raw.indexOf('\0')
    if (separator <= 0) return
    const coordinates = /^(\d+):/.exec(raw.slice(separator + 1))
    if (!coordinates) return
    const fallback = formatMatchPath(raw.slice(0, separator)) + ':' + coordinates[1] + ':[match preview exceeded the byte limit; use Read]'
    const size = Buffer.byteLength(fallback) + 1
    if (this.bytes + size > BODY_BYTES) return
    this.rows.push(fallback)
    this.bytes += size
  }

  finish(): string {
    if (!this.truncated) this.finishRow()
    return [...this.rows, ...(this.truncated ? [NOTICE] : [])].join('\n')
  }
}

export const grepTool: ToolDefinition<z.infer<typeof GrepInput>> = {
  name: 'Grep',
  description:
    'Find an unknown source location with ripgrep regex search. Scope by path or glob when known. ' +
    'Results include file:line; use Read for the exact range or narrow a truncated search.',
  schema: GrepInput,
  readOnly: true,
  execute(input, ctx): Promise<ToolOutput> {
    const args = ['--no-config', '--line-number', '--with-filename', '--null', '--no-heading', '--color', 'never',
      '--max-columns', '500', '--max-columns-preview']
    if (input.case_insensitive) args.push('-i')
    if (input.glob) args.push('--glob', input.glob)
    let base: string
    try {
      base = resolveToolPath(ctx, input.path ?? '.', 'read')
    } catch (error) {
      return Promise.resolve({ output: (error as Error).message, isError: true })
    }
    if (ctx.abortSignal.aborted) return Promise.resolve({ output: 'Grep canceled.', isError: true })
    args.push('--', input.pattern, base)
    return new Promise((resolvePromise) => {
      const child = spawn(rgPath, args, { signal: ctx.abortSignal })
      const output = new MatchOutput()
      let errorHead = Buffer.alloc(0)
      let errorTail = Buffer.alloc(0)
      let errorTruncated = false
      let spawnError: Error | undefined
      child.stdout.on('data', (chunk: Buffer) => output.append(chunk))
      child.stderr.on('data', (chunk: Buffer) => {
        const half = ERROR_BYTES / 2
        const headBytes = Math.min(chunk.length, half - errorHead.length)
        if (headBytes > 0) errorHead = Buffer.concat([errorHead, chunk.subarray(0, headBytes)])
        const rest = chunk.subarray(headBytes)
        if (rest.length === 0) return
        if (errorTail.length + rest.length > half) errorTruncated = true
        errorTail = Buffer.concat([errorTail, rest.subarray(-half)]).subarray(-half)
      })
      child.once('error', (error) => { spawnError = error })
      child.once('close', (code) => {
        if (ctx.abortSignal.aborted) return resolvePromise({ output: 'Grep canceled.', isError: true })
        if (spawnError) {
          return resolvePromise({ output: 'ripgrep failed: ' + spawnError.message, isError: true })
        }
        if (code === 1) return resolvePromise({ output: 'No matches found.', isError: false })
        if (code !== 0) {
          const stderr = errorTruncated
            ? errorHead.toString('utf8').trimEnd() + '\n[stderr omitted]\n' + errorTail.toString('utf8').trim()
            : Buffer.concat([errorHead, errorTail]).toString('utf8').trim()
          return resolvePromise({ output: 'ripgrep exited ' + code + ': ' + stderr, isError: true })
        }
        resolvePromise({ output: output.finish(), isError: false })
      })
    })
  },
}
