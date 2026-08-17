/**
 * Keyless smoke test for the anti-rot plugin: drives real tools through the
 * tools registry (`ctx.tools.execute`) with the plugin mounted and asserts the
 * compression contract end to end. Run from the repository root:
 *
 *   node --import tsx/esm testing/dsh-plugin-anti-rot/tests/anti-rot.smoke.ts
 *
 * @module anti-rot-smoke
 */

import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { CallId } from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import type { PostToolDecision, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import * as AntiRot from '../src/index.ts'

const signal = new AbortController().signal

/** A thrown-error payload with two indented frames and twelve message lines. */
const VERBOSE_FAILURE = new Error([
  'build failed',
  '    at compile (build.ts:10:5)',
  '    at Object.<anonymous> (build.ts:20:1)',
  ...Array.from({ length: 12 }, (_, i) => `diagnostic line ${i + 1}`),
].join('\n'))

/** A content fixture whose body throws `error`. */
function failingTool(error: Error) {
  return defineContentToolFixture({
    name: 'flaky',
    description: 'fails on demand',
    parameters: {},
    async execute(): Promise<ContentBlock[]> {
      throw error
    },
  })
}

/** A content fixture returning `text` successfully. */
function textTool(text: string) {
  return defineContentToolFixture({
    name: 'stable',
    description: 'succeeds',
    parameters: {},
    async execute(): Promise<ContentBlock[]> {
      return [{ type: 'text', text }]
    },
  })
}

/** Build a context with the tools registry, optional downstream listeners, and the plugin. */
async function setup(
  config: AntiRot.Config,
  downstream?: (ctx: Context) => void,
): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  downstream?.(ctx)
  await ctx.plugin(AntiRot, config)
  return ctx
}

/** Execute `name` with no arguments and flatten the result's text blocks. */
async function run(ctx: Context, name: string): Promise<ToolExecutionResult & { text: string }> {
  const result = await ctx.tools.execute({ signal, callId: CallId(`call-${name}`), name, arguments: {} })
  const text = result.content
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('')
  return { ...result, text }
}

// 1. A verbose thrown error is compressed: frames dropped, lines capped, marker appended.
{
  const ctx = await setup({ maxLines: 3 })
  ctx.tools.register(failingTool(VERBOSE_FAILURE))
  const result = await run(ctx, 'flaky')
  assert.equal(result.isError, true, 'a thrown tool stays an error result')
  assert.ok(result.text.startsWith('Error: build failed\ndiagnostic line 1\ndiagnostic line 2\n'), `kept lines wrong: ${result.text}`)
  assert.ok(!result.text.includes('at compile'), 'stack frames must be dropped')
  assert.ok(!result.text.includes('diagnostic line 3'), 'lines beyond maxLines must be omitted')
  assert.match(result.text, /\[…anti-rot: dropped 2 stack-frame lines, omitted 10 of 13 message lines…\]\n?$/)
  console.log('PASS verbose error compressed')
}

// 2. A successful result passes through byte-identical.
{
  const ctx = await setup({ maxLines: 3 })
  const verbose = ['ok', ...Array.from({ length: 20 }, (_, i) => `line ${i + 1}`)].join('\n')
  ctx.tools.register(textTool(verbose))
  const result = await run(ctx, 'stable')
  assert.equal(result.isError, false)
  assert.equal(result.text, verbose)
  console.log('PASS success result untouched')
}

// 3. A short error needs no compression: exact original content.
{
  const ctx = await setup({ maxLines: 3 })
  ctx.tools.register(failingTool(new Error('nope')))
  const result = await run(ctx, 'flaky')
  assert.equal(result.isError, true)
  assert.equal(result.text, 'Error: nope')
  console.log('PASS short error untouched')
}

// 4. Non-text downstream content passes through (compression is text-only).
{
  const ctx = await setup({ maxLines: 3 }, (ctx) => {
    ctx.on('tools/post-execute', async (): Promise<PostToolDecision> => ({
      kind: 'accept',
      content: [{ type: 'reasoning', text: 'inner monologue' }],
    }))
  })
  ctx.tools.register(failingTool(VERBOSE_FAILURE))
  const result = await run(ctx, 'flaky')
  assert.equal(result.isError, true)
  assert.deepEqual(result.content, [{ type: 'reasoning', text: 'inner monologue' }])
  console.log('PASS non-text content untouched')
}

// 5. A downstream block decision passes through as corrective feedback.
{
  const ctx = await setup({ maxLines: 3 }, (ctx) => {
    ctx.on('tools/post-execute', async (): Promise<PostToolDecision> => ({
      kind: 'block',
      feedback: [{ type: 'text', text: 'stop doing that' }],
    }))
  })
  ctx.tools.register(failingTool(VERBOSE_FAILURE))
  const result = await run(ctx, 'flaky')
  assert.equal(result.isError, true)
  assert.equal(result.text, 'stop doing that')
  assert.ok(!result.text.includes('anti-rot'))
  console.log('PASS block decision untouched')
}

// 6. Misconfiguration fails loud at load, not per call.
{
  await assert.rejects(setup({ maxLines: 0 } as AntiRot.Config), /maxLines must be a positive integer/)
  await assert.rejects(setup({ maxLines: 2.5 } as AntiRot.Config), /maxLines must be a positive integer/)
  await assert.rejects(
    setup({ maxLines: undefined } as unknown as AntiRot.Config),
    /maxLines must be a positive integer/,
  )
  console.log('PASS invalid config rejected at load')
}

// The failing-command shape real bash results take: a SUCCESS result whose
// text ends with a non-zero exit marker (shell contract: nonzero exit is
// model-interpreted, never isError).
/** A bash-shaped failing-command payload: verbose stderr body + exit marker. */
const FAILING_COMMAND = [
  '[stderr]',
  '[eval]:1',
  'throw new Error(\'boom\')',
  '^',
  'Error: boom',
  '    at [eval]:1:7',
  '    at runScriptInThisContext (node:internal/vm:219:10)',
  '    at node:internal/process/execution:451:12',
  ...Array.from({ length: 12 }, (_, i) => `diagnostic line ${i + 1}`),
  '[exit code: 1]',
].join('\n')

// 7. A failing command (non-zero exit marker, isError false) is compressed;
//    the exit marker survives as the FINAL line.
{
  const ctx = await setup({ maxLines: 3 })
  ctx.tools.register(textTool(FAILING_COMMAND))
  const result = await run(ctx, 'stable')
  assert.equal(result.isError, false, 'a failing command stays a success result')
  assert.equal(result.text.split('\n').at(-1), '[exit code: 1]', 'exit marker must be the final line')
  assert.ok(!result.text.includes('at runScriptInThisContext'), 'stack frames must be dropped')
  assert.ok(!result.text.includes('diagnostic line 4'), 'lines beyond maxLines must be omitted')
  assert.match(result.text, /…anti-rot: dropped 3 stack-frame lines, omitted \d+ of \d+ message lines…/)
  console.log('PASS failing command compressed, exit marker preserved')
}

// 8. A clean exit (exit code 0 marker) passes through byte-identical.
{
  const verbose = ['ok', ...Array.from({ length: 20 }, (_, i) => `line ${i + 1}`), '[exit code: 0]'].join('\n')
  const ctx = await setup({ maxLines: 3 })
  ctx.tools.register(textTool(verbose))
  const result = await run(ctx, 'stable')
  assert.equal(result.text, verbose)
  console.log('PASS clean exit untouched')
}

// 9. Marker look-alikes that don't match the contract stay untouched.
{
  const lookalikes = [
    '[exit code: 5]', // no preceding newline: first line, not a trailing marker
    'out\n[exit code: 0]', // zero exit
    'echo "[exit code: 7]"', // mid-text, not final
  ]
  for (const text of lookalikes) {
    const ctx = await setup({ maxLines: 2 })
    ctx.tools.register(textTool(text))
    const result = await run(ctx, 'stable')
    assert.equal(result.text, text, `look-alike must pass through: ${text}`)
  }
  console.log('PASS marker look-alikes untouched')
}

// 10. An isError result WITH a trailing non-zero marker compresses once, and
//     keeps the marker final (both signals firing on one result).
{
  const ctx = await setup({ maxLines: 2 })
  ctx.tools.register(failingTool(new Error([...Array.from({ length: 10 }, (_, i) => `m${i + 1}`), '[exit code: 3]'].join('\n'))))
  const result = await run(ctx, 'flaky')
  assert.equal(result.isError, true)
  assert.equal(result.text.split('\n').at(-1), '[exit code: 3]')
  assert.match(result.text, /…anti-rot: dropped 0 stack-frame lines, omitted \d+ of \d+ message lines…\]\n\[exit code: 3\]$/)
  console.log('PASS isError + exit marker combined')
}

console.log('ALL PASS')
