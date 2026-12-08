import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { grepTool } from '../../src/tools/grep.js'
import { makeCtx } from '../helpers/tool-ctx.js'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'athena-grep-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('grepTool', () => {
  it('preserves file:line for explicit file and scoped directory matches', async () => {
    const path = join(dir, 'a.txt')
    writeFileSync(path, 'hello needle world\nsecond line\n')
    writeFileSync(join(dir, 'b.ts'), 'an excluded needle\n')
    const directory = await grepTool.execute({ pattern: 'needle', glob: '*.txt' }, makeCtx(dir))
    const file = await grepTool.execute({ pattern: 'needle', path }, makeCtx(dir))
    for (const result of [directory, file]) {
      expect(result.isError).toBe(false)
      expect(result.output).toBe(path + ':1:hello needle world')
    }
  })

  it.skipIf(process.platform === 'win32')('keeps a POSIX filename containing newline in one display record', async () => {
    const path = join(dir, 'two\nlines.txt')
    writeFileSync(path, 'needle\n')
    const result = await grepTool.execute({ pattern: 'needle', path }, makeCtx(dir))
    expect(result).toEqual({ output: JSON.stringify(path) + ':1:needle', isError: false })
  })

  it('pins record formatting instead of inheriting a ripgrep config', async () => {
    const path = join(dir, 'matched.txt')
    const config = join(dir, 'rg-config')
    writeFileSync(path, 'needle\n')
    writeFileSync(config, '--stats\n')
    vi.stubEnv('RIPGREP_CONFIG_PATH', config)
    try {
      expect(await grepTool.execute({ pattern: 'needle', path }, makeCtx(dir)))
        .toEqual({ output: path + ':1:needle', isError: false })
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('keeps coordinates and explicitly marks incomplete long matches', async () => {
    const path = join(dir, 'long.txt')
    writeFileSync(path, '📎'.repeat(600) + 'needle' + '📎'.repeat(600) + '\n')
    const result = await grepTool.execute({ pattern: 'needle', path }, makeCtx(dir))
    expect(result.isError).toBe(false)
    expect(result.output).toMatch(new RegExp(basename(path, '.txt') + '\\.txt:1:'))
    expect(result.output).toMatch(/omitted end of long line/)
    expect(result.output).not.toContain('�')
  })

  it('keeps file and line when a grapheme-heavy preview alone exceeds the byte cap', async () => {
    const path = join(dir, 'complex.txt')
    const family = '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}\u200d\u{1f466}'
    writeFileSync(path, 'needle ' + family.repeat(650) + '\n')
    const result = await grepTool.execute({ pattern: 'needle', path }, makeCtx(dir))
    expect(result.isError).toBe(false)
    expect(result.output).toContain(path + ':1:[match preview exceeded the byte limit; use Read]')
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(12_288)
  })

  it('distinguishes no-match, bad regex, unresolved path and cancellation', async () => {
    writeFileSync(join(dir, 'a.txt'), 'nothing here\n')
    const noMatch = await grepTool.execute({ pattern: 'zzz_absent_zzz' }, makeCtx(dir))
    expect(noMatch).toEqual({ output: 'No matches found.', isError: false })
    expect((await grepTool.execute({ pattern: '[' }, makeCtx(dir))).isError).toBe(true)
    expect((await grepTool.execute({ pattern: 'x', path: 'missing' }, makeCtx(dir))).isError).toBe(true)
    const resolvePath = vi.fn(() => { throw new Error('scoped read denied') })
    expect((await grepTool.execute({ pattern: 'x', path: 'denied' }, makeCtx(dir, { resolvePath }))).output)
      .toBe('scoped read denied')
    expect(resolvePath).toHaveBeenCalledWith('denied', 'read')
    const controller = new AbortController()
    controller.abort()
    expect((await grepTool.execute({ pattern: '.', path: dir },
      makeCtx(dir, { abortSignal: controller.signal }))).isError).toBe(true)
  })

  it('keeps the cause when an invalid regex has a long diagnostic', async () => {
    const path = join(dir, 'test.txt')
    writeFileSync(path, 'needle\n')
    const result = await grepTool.execute({ pattern: 'a'.repeat(5000) + '[', path }, makeCtx(dir))
    expect(result.isError).toBe(true)
    expect(result.output).toContain('[stderr omitted]')
    expect(result.output).toMatch(/unclosed character class|unclosed bracket/i)
    expect(Buffer.byteLength(result.output)).toBeLessThan(2400)
  })

  it('caps UTF-8 bytes and never returns a partial record', async () => {
    const path = join(dir, 'big.txt')
    const line = 'needle ' + '🔎'.repeat(90)
    writeFileSync(path, (line + '\n').repeat(2000))
    const result = await grepTool.execute({ pattern: 'needle' }, makeCtx(dir))
    expect(result.isError).toBe(false)
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(12_288)
    const rows = result.output.split('\n')
    expect(rows.pop()).toMatch(/truncated.*narrow/i)
    expect(rows.length).toBeGreaterThan(1)
    for (const [index, row] of rows.entries()) expect(row).toBe(path + ':' + (index + 1) + ':' + line)
  })
  it('caps decoded UTF-8 bytes even when real ripgrep emits malformed source bytes', async () => {
    const path = join(dir, 'invalid.txt')
    const row = Buffer.concat([Buffer.from('needle '), Buffer.alloc(400, 0xff), Buffer.from('\n')])
    writeFileSync(path, Buffer.concat(Array.from({ length: 35 }, () => row)))
    const result = await grepTool.execute({ pattern: 'needle', path }, makeCtx(dir))
    expect(result.isError).toBe(false)
    expect(Buffer.byteLength(result.output, 'utf8')).toBeLessThanOrEqual(12_288)
    const rows = result.output.split('\n')
    expect(rows.pop()).toMatch(/truncated.*narrow/i)
    expect(rows.length).toBeGreaterThan(0)
    rows.forEach((value, index) => expect(value).toBe(path + ':' + (index + 1) + ':needle ' + '\ufffd'.repeat(400)))
  })
})
