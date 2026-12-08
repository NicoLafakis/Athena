import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { readTool } from '../../src/tools/read.js'
import { assertReadPrecondition } from '../../src/tools/files.js'
import { makeCtx } from '../helpers/tool-ctx.js'
import { ResourcePolicy } from '../../src/harness/resource-policy.js'

const observed = vi.hoisted(() => ({
  streams: [] as import('node:fs').ReadStream[],
  handles: [] as import('node:fs/promises').FileHandle[],
  beforeSecondRead: undefined as (() => void) | undefined,
  afterClose: undefined as (() => void) | undefined,
}))
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, createReadStream: (...args: Parameters<typeof fs.createReadStream>) => {
    if (observed.streams.length === 1) observed.beforeSecondRead?.()
    const stream = fs.createReadStream(...args)
    observed.streams.push(stream)
    return stream
  } }
})
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, async open(...args: Parameters<typeof fs.open>) {
    const handle = await fs.open(...args)
    observed.handles.push(handle)
    let reads = 0
    const close = handle.close.bind(handle)
    vi.spyOn(handle, 'close').mockImplementation(async () => {
      await close()
      observed.afterClose?.()
    })
    const read = handle.read.bind(handle)
    vi.spyOn(handle, 'read').mockImplementation(((...readArgs: Parameters<typeof read>) => {
      if (++reads === 2) observed.beforeSecondRead?.()
      return read(...readArgs)
    }) as typeof read)
    return handle
  } }
})

let dir: string
beforeEach(() => {
  observed.streams.length = 0
  observed.handles.length = 0
  observed.beforeSecondRead = undefined
  observed.afterClose = undefined
  dir = mkdtempSync(join(tmpdir(), 'athena-read-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('readTool', () => {
  it.each([false, true])('releases the single opened descriptor (hash guard %s)', async hashGuard => {
    const path = join(dir, 'release.txt')
    writeFileSync(path, 'hello\n')
    const ctx = makeCtx(dir, hashGuard ? { fileReadHashes: new Map() } : {})
    const result = await readTool.execute({ file_path: path }, ctx)
    expect(result.isError).toBe(false)
    expect(observed.streams.length + observed.handles.length).toBe(1)
    expect(observed.streams.every(stream => stream.closed)).toBe(true)
    expect(observed.handles.every(handle => handle.fd === -1)).toBe(true)
    if (hashGuard) {
      expect(ctx.fileReadHashes?.get(path)).toBe(createHash('sha256').update('hello\n').digest('hex'))
      await expect(assertReadPrecondition(path, ctx)).resolves.toBeUndefined()
      writeFileSync(path, 'edited\n')
      await expect(assertReadPrecondition(path, ctx)).rejects.toThrow(/changed on disk/)
    }
  })
  it.skipIf(process.platform !== 'linux')('reads a stable procfs excerpt without registering edit evidence', async () => {
    const path = '/proc/version'
    const ctx = makeCtx(dir, { fileReadHashes: new Map() })
    expect(await readTool.execute({ file_path: path }, ctx)).toMatchObject({
      isError: false, output: expect.stringContaining('Linux version'),
    })
    expect(ctx.fileReadRegistry.has(path)).toBe(false)
    expect(ctx.fileReadHashes?.has(path)).toBe(false)
  })

  it('closes on cancellation and reports the read error', async () => {
    writeFileSync(join(dir, 'cancel.txt'), 'hello\n')
    const controller = new AbortController(); controller.abort()
    const result = await readTool.execute({ file_path: join(dir, 'cancel.txt') },
      makeCtx(dir, { abortSignal: controller.signal }))
    expect(result.isError).toBe(true)
    expect(observed.streams).toHaveLength(0)
    expect(observed.handles).toHaveLength(0)
  })
  it('returns a structured error when canceled with a non-Error reason during hashing', async () => {
    const path = join(dir, 'cancel-mid-read.txt')
    writeFileSync(path, 'a'.repeat(140_000))
    const controller = new AbortController()
    observed.beforeSecondRead = () => controller.abort(null)
    const ctx = makeCtx(dir, { abortSignal: controller.signal, fileReadHashes: new Map() })
    expect(await readTool.execute({ file_path: path }, ctx)).toMatchObject({
      output: expect.stringContaining('Read canceled'), isError: true,
    })
    expect(ctx.fileReadRegistry.has(path)).toBe(false)
    expect(observed.handles.every(handle => handle.fd === -1)).toBe(true)
  })

  it('closes failed directory reads instead of hanging or retaining a handle', async () => {
    const result = await readTool.execute({ file_path: dir }, makeCtx(dir))
    expect(result.isError).toBe(true)
    expect(observed.streams.every(stream => stream.closed)).toBe(true)
    expect(observed.handles.every(handle => handle.fd === -1)).toBe(true)
  })
  it.each([false, true])('does not register uncertain evidence (prior state %s)', async prior => {
    const path = join(dir, 'drift.txt')
    const original = 'old heading\nline to find\n' + 'x'.repeat(150_000)
    writeFileSync(path, original)
    for (const action of ['mutate', 'replace', 'cancel', 'fail'] as const) {
      observed.streams.length = 0
      writeFileSync(path, original)
      const previousHash = createHash('sha256').update(original).digest('hex')
      const controller = new AbortController()
      const ctx = makeCtx(dir, {
        fileReadRegistry: new Set(prior ? [path] : []),
        fileReadHashes: new Map(prior ? [[path, previousHash]] : []),
        abortSignal: controller.signal,
      })
      const barrier = vi.fn(() => {
        if (action === 'mutate') writeFileSync(path, 'different bytes\n' + 'y'.repeat(150_000))
        if (action === 'replace') {
          const incoming = join(dir, 'new.txt')
          writeFileSync(incoming, 'replacement bytes')
          renameSync(incoming, path)
        }
        if (action === 'cancel') controller.abort()
        if (action === 'fail') throw new Error('simulated read failure before completing the digest')
      })
      if (action === 'replace') observed.afterClose = barrier
      else observed.beforeSecondRead = barrier
      const result = await readTool.execute({ file_path: path, offset: 1, limit: 1 }, ctx)
      observed.beforeSecondRead = undefined
      observed.afterClose = undefined
      expect(barrier).toHaveBeenCalledOnce()
      expect(result.isError).toBe(true)
      expect(ctx.fileReadRegistry.has(path)).toBe(prior)
      expect(ctx.fileReadHashes?.get(path)).toBe(prior ? previousHash : undefined)
      if (action === 'mutate' || action === 'replace' || !prior) {
        await expect(assertReadPrecondition(path, ctx)).rejects.toThrow(/(not Read|changed on disk)/)
      }
    }
  })
  it('numbers lines cat -n style and registers the file in fileReadRegistry', async () => {
    const path = join(dir, 'a.txt')
    writeFileSync(path, 'alpha\nbeta\n')
    const ctx = makeCtx(dir)
    const res = await readTool.execute({ file_path: path }, ctx)
    expect(res.isError).toBe(false)
    expect(res.output).toBe('     1\talpha\n     2\tbeta')
    expect(ctx.fileReadRegistry.has(resolve(path))).toBe(true)
  })
  it('applies offset and limit without inventing a total', async () => {
    const path = join(dir, 'b.txt')
    writeFileSync(path, 'one\ntwo\nthree\nfour\nfive\n')
    const ctx = makeCtx(dir)
    const res = await readTool.execute({ file_path: path, offset: 2, limit: 2 }, ctx)
    expect(res.output).toBe('     2\ttwo\n     3\tthree\n(truncated: next offset=4)')
    expect((await readTool.execute({ file_path: path, offset: 4, limit: 2 }, ctx)).output)
      .toBe('     4\tfour\n     5\tfive')
  })
  it('bounds default output by 120 lines and 12 KiB; ranges recover exact evidence', async () => {
    const path = join(dir, 'big.txt')
    const lines = Array.from({ length: 2500 }, (_, i) => 'line ' + (i + 1) + ' ' + 'x'.repeat(72))
    writeFileSync(path, lines.join('\n') + '\n')
    const ctx = makeCtx(dir)
    const res = await readTool.execute({ file_path: path }, ctx)
    expect(res.isError).toBe(false)
    expect(Buffer.byteLength(res.output)).toBeLessThanOrEqual(12_288)
    expect(res.output.split('\n')).toHaveLength(121)
    expect(res.output.split('\n')[119]).toBe('   120\t' + lines[119])
    expect(res.output).toContain('next offset=121')
    const exact = await readTool.execute({ file_path: path, offset: 995, limit: 7 }, ctx)
    expect(exact.output).toContain(lines[999])
    expect(exact.output).toContain('next offset=1002')
  })
  it('has recoverable Unicode columns on a long CRLF line', async () => {
    const path = join(dir, 'long.txt')
    const line = '\u{1f4ce}'.repeat(5000) + '\tTAIL'
    writeFileSync(path, line + '\r\nnext\r\n')
    const ctx = makeCtx(dir)
    let column: number | undefined
    const recovered: string[] = []
    for (let page = 0; page < 5; page++) {
      const result = await readTool.execute({ file_path: path, offset: 1, limit: 1,
        ...(column ? { column } : {}) }, ctx)
      expect(result.isError).toBe(false)
      expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(12_288)
      expect(result.output).not.toContain('\uFFFD')
      recovered.push(result.output.split('\n')[0]!.split('\t').slice(1).join('\t'))
      const next = /next offset=1 column=(\d+)/.exec(result.output)
      if (page === 0) expect(next?.[1]).toBe('3039')
      if (!next) break
      column = Number(next[1])
    }
    expect(recovered.join('')).toBe(line)
    expect((await readTool.execute({ file_path: path, offset: 2 }, ctx)).output).toBe('     2\tnext')
  })
  it('does not advertise an unusable next offset near the display scan boundary', async () => {
    const path = join(dir, 'boundary.txt')
    writeFileSync(path, 'a'.repeat(9_999_970) + '\nb\n' + 'c'.repeat(500))
    const ctx = makeCtx(dir)
    const page = await readTool.execute({ file_path: path, offset: 2, limit: 1 }, ctx)
    expect(page).toMatchObject({ isError: false, output: expect.stringContaining('     2\tb') })
    expect(page.output).toContain('scan limit')
    expect(page.output).not.toContain('next offset=')
    expect((await readTool.execute({ file_path: path, offset: 3 }, ctx)).isError).toBe(true)
  })

  it('keeps a usable next offset for a short complete line near the display scan boundary', async () => {
    const path = join(dir, 'reachable-boundary.txt')
    writeFileSync(path, 'a'.repeat(9_970_000) + '\nb\nc\n' + 'd'.repeat(100_000))
    const ctx = makeCtx(dir)
    const page = await readTool.execute({ file_path: path, offset: 2, limit: 1 }, ctx)
    expect(page).toMatchObject({ isError: false, output: expect.stringContaining('next offset=3') })
    expect((await readTool.execute({ file_path: path, offset: 3, limit: 1 }, ctx)).output).toContain('     3\tc')
  })

  it.skipIf(process.platform === 'win32')('rejects a named pipe even when no writer is present', async () => {
    const path = join(dir, 'unopened-fifo')
    execFileSync('mkfifo', [path])
    expect(await readTool.execute({ file_path: path }, makeCtx(dir))).toMatchObject({
      isError: true, output: expect.stringContaining('Not a regular file'),
    })
  })

  it.skipIf(process.platform !== 'linux')('does not register pseudo-files when an unguarded page stops before EOF', async () => {
    const path = '/proc/cpuinfo'
    const ctx = makeCtx(dir)
    expect(await readTool.execute({ file_path: path, limit: 1 }, ctx)).toMatchObject({
      isError: false, output: expect.stringContaining('next offset=2'),
    })
    expect(ctx.fileReadRegistry.has(path)).toBe(false)
  })

  it('distinguishes cap before offset from EOF and still registers confirmed empty files', async () => {
    const long = join(dir, 'outside.txt')
    const empty = join(dir, 'empty.txt')
    writeFileSync(long, 'x'.repeat(10_100_000) + '\nneedle\n')
    writeFileSync(empty, '')
    const ctx = makeCtx(dir, { fileReadHashes: new Map() })
    const unavailable = await readTool.execute({ file_path: long, offset: 2 }, ctx)
    expect(unavailable.isError).toBe(true)
    expect(unavailable.output).toMatch(/scan/i)
    expect(unavailable.output).not.toMatch(/next offset|EOF/)
    expect(ctx.fileReadRegistry.has(long)).toBe(false)
    expect((await readTool.execute({ file_path: empty }, ctx)).isError).toBe(false)
    expect(ctx.fileReadRegistry.has(empty)).toBe(true)
    expect(ctx.fileReadHashes?.get(empty)).toBe(createHash('sha256').digest('hex'))
  })
  it('preserves resource policy for aliases outside the allowed root', async () => {
    const workspace = join(dir, 'inside')
    const outside = join(dir, 'elsewhere')
    mkdirSync(workspace)
    mkdirSync(outside)
    writeFileSync(join(outside, 'outside.txt'), 'not in the read boundary')
    symlinkSync(outside, join(workspace, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
    const policy = new ResourcePolicy(workspace)
    const ctx = makeCtx(workspace, { resolvePath: (path, access) => policy.resolvePath(path, access) })
    for (const file_path of [join(outside, 'outside.txt'), join('alias', 'outside.txt')]) {
      const result = await readTool.execute({ file_path }, ctx)
      expect(result.isError).toBe(true)
      expect(result.output).toMatch(/outside sandbox roots denied/)
    }
    expect(ctx.fileReadRegistry.size).toBe(0)
    expect(observed.handles).toHaveLength(0)
  })
  it('keeps a confirmed past-EOF selection empty without fresh edit evidence', async () => {
    const path = join(dir, 'past.txt')
    writeFileSync(path, 'only one line')
    const ctx = makeCtx(dir, { fileReadHashes: new Map() })
    expect(await readTool.execute({ file_path: path, offset: 2 }, ctx))
      .toEqual({ output: '', isError: false })
    expect(ctx.fileReadRegistry.has(path)).toBe(false)
    expect(ctx.fileReadHashes?.has(path)).toBe(false)
  })
  it('errors on missing file', async () => {
    const missing = join(dir, 'nope.txt')
    const res = await readTool.execute({ file_path: missing }, makeCtx(dir))
    expect(res.isError).toBe(true)
    expect(res.output).toContain(resolve(missing))
  })
})
