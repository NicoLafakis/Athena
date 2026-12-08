import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MessageParam, ToolResultBlockParam } from '@anthropic-ai/sdk/resources/messages'
import { Engine } from '../../src/engine/loop.js'
import type { ModelClient } from '../../src/engine/client.js'
import { EngineEventBus } from '../../src/engine/events.js'
import { ContextManager, estimateRequestTokens } from '../../src/engine/context.js'
import { toResponsesInput } from '../../src/engine/openai-client.js'
import { HookRunner } from '../../src/harness/hooks.js'
import { ToolRegistry } from '../../src/tools/registry.js'
import { readTool } from '../../src/tools/read.js'
import type { EngineEvent, ToolDefinition } from '../../src/engine/types.js'
import { makeCtx } from '../helpers/tool-ctx.js'
import { MockAnthropicClient, textBlock, toolUseBlock } from '../helpers/mock-client.js'

function results(messages: MessageParam[]) {
  return messages.flatMap(message => typeof message.content === 'string' ? [] :
    message.content.filter((block): block is ToolResultBlockParam => block.type === 'tool_result'))
}

describe('provider-bound tool evidence', () => {
  it('omits only an exact built-in twin, preserves changes and never mutates saved evidence', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'athena-evidence-'))
    try {
      const path = join(dir, 'example.ts')
      const first = 'export const OLD_VALUE = "' + 'x'.repeat(4000) + '"\n'
      const changed = 'export const NEW_VALUE = "' + 'y'.repeat(4000) + '"\n'
      writeFileSync(path, first)
      const input = { file_path: path }
      const script = [
        { blocks: [toolUseBlock('first-id', 'Read', input)], stopReason: 'tool_use' as const },
        { blocks: [toolUseBlock('same-id', 'Read', input)], stopReason: 'tool_use' as const },
        { blocks: [toolUseBlock('changed-id', 'Read', input)], stopReason: 'tool_use' as const },
        { blocks: [textBlock('Done')], stopReason: 'end_turn' as const },
      ]
      const saved: MessageParam[][] = []
      const events: EngineEvent[] = []
      const bus = new EngineEventBus()
      bus.on(event => events.push(event))
      const check = vi.fn(() => ({ decision: 'allow' as const, reason: 'test fixture' }))
      const registry = new ToolRegistry()
      registry.register(readTool as ToolDefinition<never>)
      const scripted = new MockAnthropicClient(script)
      const contexts: Omit<Parameters<ModelClient['stream']>[0], 'signal'>[] = []
      const contextManager = new ContextManager({ modelWindowTokens: 1_000_000, keepRecentMessages: 4 })
      const fits = vi.spyOn(contextManager, 'fitsEstimated')
      const client: ModelClient = {
        async stream(params, callbacks) {
          const { model, system, messages, tools, maxTokens, thinking, effort } = params
          contexts.push(structuredClone({ model, system, messages, tools, maxTokens, thinking, effort }))
          if (scripted.calls.length === 2) writeFileSync(path, changed)
          return scripted.stream(params, callbacks)
        },
        complete: params => scripted.complete(params),
      }
      const engine = new Engine({
        bus, client, contextManager, preflightContext: true,
        model: 'sonnet', effort: 'high', systemPrompt: 'fixture', maxTokens: 4096,
        gate: { check, grantSession: () => {} },
        hooks: new HookRunner([]),
        registry, toolContext: makeCtx(dir, { fileReadHashes: new Map() }),
        onMessagesChanged: value => saved.push(structuredClone(value)),
      })
      await engine.runTurn('Read the source three times.')
      expect(check).toHaveBeenCalledTimes(3)
      const raw = results(saved.at(-1)!)
      const projected = results(scripted.calls.at(-1)!)
      expect(raw.map(block => block.tool_use_id)).toEqual(['first-id', 'same-id', 'changed-id'])
      expect(projected.map(block => block.tool_use_id)).toEqual(raw.map(block => block.tool_use_id))
      expect(projected.map(block => block.is_error)).toEqual(raw.map(block => block.is_error))
      expect(projected[0]?.content).toBe(raw[0]?.content)
      expect(raw[1]?.content).toBe(raw[0]?.content)
      expect(projected[1]?.content).toContain('first-id')
      expect(projected[1]?.content).not.toContain('OLD_VALUE')
      expect(projected[2]?.content).toBe(raw[2]?.content)
      expect(projected[2]?.content).toContain('NEW_VALUE')
      const bytes = (blocks: ToolResultBlockParam[]) => blocks.slice(0, 2)
        .reduce((n, block) => n + Buffer.byteLength(String(block.content)), 0)
      expect(bytes(projected)).toBeLessThanOrEqual(bytes(raw) * 0.6)
      expect(events.filter(event => event.type === 'tool-result')).toMatchObject(raw.map(block => ({
        id: block.tool_use_id, output: block.content, isError: false,
      })))
      expect(fits.mock.calls.map(([estimated]) => estimated))
        .toEqual(contexts.flatMap(({ system, messages, tools }) => {
          const estimate = estimateRequestTokens({ system, messages, tools })
          return [estimate, estimate] // preflight compaction gate and request-fit gate
        }))
      const openAI = toResponsesInput(scripted.calls.at(-1)!) as { type: string; call_id?: string; output?: string }[]
      expect(openAI.filter(item => item.type === 'function_call_output')).toMatchObject(
        projected.map(block => ({ call_id: block.tool_use_id, output: block.content })),
      )
      const unprojected = contexts.map(context => ({
        ...context,
        messages: context.messages.map(message => typeof message.content === 'string' ? message : {
          ...message,
          content: message.content.map(block => block.type === 'tool_result' && block.tool_use_id === 'same-id'
            ? { ...block, content: raw[1]?.content } : block),
        }),
      }))
      const projectedBytes = contexts.reduce((n, request) => n + Buffer.byteLength(JSON.stringify(request)), 0)
      const unprojectedBytes = unprojected.reduce((n, request) => n + Buffer.byteLength(JSON.stringify(request)), 0)
      expect(projectedBytes).toBeLessThan(unprojectedBytes)
      if (process.env.ATHENA_OFFLINE_BENCH) {
        console.log({ duplicateOffBytes: bytes(raw), duplicateOnBytes: bytes(projected),
          completeRequestsOffBytes: unprojectedBytes, completeRequestsOnBytes: projectedBytes })
      }
      const currentRaw = engine['messages']
      const compacted = await (new ContextManager({ modelWindowTokens: 1_000_000, keepRecentMessages: 5 }))
        .compact(currentRaw, async () => 'mock summary')
      const retained = results(engine['projectSourceEvidence'](compacted.messages))
      expect(retained.map(block => block.tool_use_id)).not.toContain('first-id')
      expect(retained.find(block => block.tool_use_id === 'same-id')?.content).toBe(raw[1]?.content)
      engine.setProvider('openai')
      expect(results(engine['outboundMessages']())[1]?.content).toBe(projected[1]?.content)
      engine.loadMessages(structuredClone(saved.at(-1)!))
      expect(results(engine['outboundMessages']()).map(block => block.content))
        .toEqual(raw.map(block => block.content))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  it.each(['hook rewrite', 'hook context', 'shell', 'MCP', 'rich', 'denied'] as const)(
    'fails open to intact result on %s',
    async (kind) => {
      const dir = mkdtempSync(join(tmpdir(), 'athena-evidence-control-'))
      try {
        const path = join(dir, 'example.ts')
        const body = 'const VALUE = "' + 'x'.repeat(4000) + '"\n'
        writeFileSync(path, body)
        const input = { file_path: path }
        const name = kind === 'shell' ? 'Bash' : kind === 'MCP' ? 'mcp__fix__find' : 'Read'
        const registry = new ToolRegistry()
        const builtIn = name === 'Read' && kind !== 'rich'
        if (builtIn) registry.register(readTool as ToolDefinition<never>)
        else {
          registry.register({
            name, schema: readTool.schema, description: kind, readOnly: true,
            execute: async () => ({
              output: body, isError: false,
              ...(kind === 'rich' ? { content: [{ type: 'text' as const, text: body }] } : {}),
            }),
          } as unknown as ToolDefinition<never>)
        }
        const hooks = new HookRunner([])
        vi.spyOn(hooks, 'run').mockImplementation(async event => ({
          allowed: true,
          ...(kind === 'hook rewrite' && event === 'PreToolUse' ? { updatedInput: input } : {}),
          ...(kind === 'hook context' && event === 'PostToolUse' ? { addedContext: 'independent hook context' } : {}),
        }))
        const check = vi.fn(() => kind === 'denied'
          ? { decision: 'deny' as const, reason: 'fixture denied' }
          : { decision: 'allow' as const, reason: 'fixture allowed' })
        const client = new MockAnthropicClient([
          { blocks: [toolUseBlock('control-1', name, input), toolUseBlock('control-2', name, input)], stopReason: 'tool_use' },
          { blocks: [textBlock('Done')], stopReason: 'end_turn' },
        ])
        const saved: MessageParam[][] = []
        const engine = new Engine({
          bus: new EngineEventBus(), client, contextManager: new ContextManager({ modelWindowTokens: 1_000_000 }),
          model: 'sonnet', effort: 'high', systemPrompt: 'fixture', maxTokens: 4096,
          gate: { check, grantSession: () => {} }, hooks, registry, toolContext: makeCtx(dir),
          onMessagesChanged: messages => saved.push(structuredClone(messages)),
        })
        await engine.runTurn('Capture two control results.')
        expect(check).toHaveBeenCalledTimes(2)
        const raw = results(saved.at(-1)!)
        const projected = results(client.calls.at(-1)!)
        expect(projected).toEqual(raw)
        expect(projected.map(block => block.tool_use_id)).toEqual(['control-1', 'control-2'])
        expect(projected.map(block => block.is_error)).toEqual([kind === 'denied', kind === 'denied'])
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )
  it('isolates duplicate references when four sessions run and one cancels', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'athena-parallel-evidence-'))
    try {
      const path = join(dir, 'shared-source.ts')
      writeFileSync(path, 'const shared = "' + 'x'.repeat(4000) + '"\n')
      const outcomes = await Promise.all([0, 1, 2, 3].map(async session => {
        const registry = new ToolRegistry()
        registry.register(readTool as ToolDefinition<never>)
        const controller = new AbortController()
        const prefix = 'session-' + session
        const scripted = new MockAnthropicClient([
          { blocks: [toolUseBlock(prefix + '-original', 'Read', { file_path: path })], stopReason: 'tool_use' },
          { blocks: [toolUseBlock(prefix + '-repeat', 'Read', { file_path: path })], stopReason: 'tool_use' },
          { blocks: [textBlock('Done')], stopReason: 'end_turn' },
        ])
        const client: ModelClient = {
          async stream(params, callbacks) {
            const response = await scripted.stream(params, callbacks)
            if (session === 1 && scripted.calls.length === 2) controller.abort()
            return response
          },
          complete: params => scripted.complete(params),
        }
        const engine = new Engine({
          client, bus: new EngineEventBus(), registry, abortController: controller,
          model: 'sonnet', effort: 'high', systemPrompt: 'parallel synthetic runs', maxTokens: 4096,
          gate: { check: () => ({ decision: 'allow', reason: 'test gate' }), grantSession: () => {} },
          hooks: new HookRunner([]), contextManager: new ContextManager({ modelWindowTokens: 1_000_000 }),
          toolContext: makeCtx(dir, { fileReadHashes: new Map() }),
        })
        await engine.runTurn('Read our shared synthetic source twice.')
        return { session, prefix, last: results(scripted.calls.at(-1)!) }
      }))
      for (const { session, prefix, last } of outcomes) {
        const serialized = JSON.stringify(last)
        for (const other of [0, 1, 2, 3].filter(index => index !== session)) {
          expect(serialized).not.toContain('session-' + other + '-')
        }
        if (session === 1) {
          expect(last.map(block => block.tool_use_id)).toEqual([prefix + '-original'])
        } else {
          expect(last.map(block => block.tool_use_id)).toEqual([prefix + '-original', prefix + '-repeat'])
          expect(last[1]?.content).toContain(prefix + '-original')
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
