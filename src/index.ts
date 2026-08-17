/**
 * The anti-rot PLUGIN: a `tools/post-execute` transformer that compresses
 * verbose tool ERROR payloads before they reach model context and the session
 * log. A failed call's text is reduced to its first `maxLines` message lines
 * with indented `at …` stack-frame lines dropped and an elision marker naming
 * what was removed, so a child process that dies mid-traceback no longer
 * spends its whole stack on the context budget.
 *
 * It registers no service and owns no storage. Success results pass through
 * untouched: bounding oversized successful text is the spill policy's job
 * (`@deepseek-ai/dsh-spill-policy`), and the two compose because both
 * delegate through `next()`.
 *
 * ## Deliberately narrow
 *
 * - Two failure signals, nothing else: an `isError` result (infrastructure
 *   failures — spawn errors, aborts), or a trailing non-zero `[exit code: N]`
 *   marker per the shell tools' shared rendering contract (failing commands
 *   are model-interpreted SUCCESS results by contract, so the marker is the
 *   only failing-command signal). A clean exit (or no marker) leaves the
 *   result untouched.
 * - The exit marker is re-appended as the final line of any replacement: the
 *   model is instructed to check it, and the terminal card's exit pill
 *   parses it from the end of the text.
 * - Corrective `block` feedback and value replacements from downstream
 *   listeners pass through unchanged.
 * - Plain-text content only: any non-text block leaves the result untouched.
 * - Nested Code Mode sub-dispatches (`exec.parent` set) are skipped; bounding
 *   their durable log copy would be a separate `tools/code-dispatch-log` arm.
 * - The frame heuristic matches indented JavaScript frames (`/^\s+at\s/`), so
 *   a message line beginning with an unindented "at " survives.
 *
 * All imports are type-only: the emitted JavaScript has no runtime imports,
 * which lets one build run under the source checkout, a `--patch` overlay,
 * and a profile-installed package unchanged.
 *
 * @module dsh-plugin-anti-rot
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { PostToolDecision } from '@deepseek-ai/dsh-tools'

/** Plugin config. */
export interface Config {
  /** Maximum message lines kept in a compressed error payload. */
  maxLines: number
}

/** Cordis plugin name used by loader diagnostics. */
export const name = 'anti-rot'

/** Require the tool registry: its `tools/post-execute` waterfall is the extension point. */
export const inject = ['tools']

/** One indented JavaScript stack-frame line (`    at fn (file:1:1)`). */
const FRAME_LINE = /^\s+at\s/

/**
 * The shell tools' trailing exit marker (`…\n[exit code: 3]`), per the shared
 * rendering contract in `@deepseek-ai/dsh-shell` (`parseExitStatus`). A
 * non-zero exit code is a model-interpreted SUCCESS result, never `isError`,
 * so this marker is the only failure signal for the commonest verbose-error
 * source: failing bash/pwsh commands.
 */
const EXIT_MARKER = /\n\[exit code: (\d+)\]$/

/**
 * All-text content flattened to one string, or `undefined` when any block is
 * non-text.
 * @param content - the content blocks of one tool result.
 * @returns the concatenated text, or `undefined` when compression must not run.
 */
function flattenText(content: ContentBlock[]): string | undefined {
  let text = ''
  for (const block of content) {
    if (block.type !== 'text') return undefined
    text += block.text
  }
  return text
}

/**
 * Compress one error payload: drop indented stack-frame lines, keep at most
 * `maxLines` of the remaining message lines, and append an elision marker
 * naming what was removed.
 * @param text - the flattened error text.
 * @param maxLines - the cap on kept message lines.
 * @returns the compressed text, or `undefined` when the text already fits
 *          (nothing would be dropped or omitted).
 */
function compress(text: string, maxLines: number): string | undefined {
  const lines = text.split('\n')
  const messageLines = lines.filter(line => !FRAME_LINE.test(line))
  const frameCount = lines.length - messageLines.length
  const kept = messageLines.slice(0, maxLines)
  const omittedCount = messageLines.length - kept.length
  if (frameCount === 0 && omittedCount === 0) return undefined
  const marker = `[…anti-rot: dropped ${frameCount} stack-frame lines, omitted ${omittedCount} of ${messageLines.length} message lines…]`
  return kept.length > 0 ? `${kept.join('\n')}\n${marker}` : marker
}

export function apply(ctx: Context, config: Config): void {
  const maxLines = config.maxLines
  if (!Number.isInteger(maxLines) || maxLines < 1) {
    throw new Error(`anti-rot: maxLines must be a positive integer (got ${String(maxLines)})`)
  }

  ctx.on('tools/post-execute', async (exec, result, next): Promise<PostToolDecision> => {
    // Delegate first so downstream listeners settle; we shape whatever they
    // accepted (a `block` decision is corrective feedback, not ours to compress).
    const decision = await next()
    if (decision.kind !== 'accept' || Object.hasOwn(decision, 'value') || exec.parent !== undefined) return decision
    const content = decision.content ?? result.content
    const text = flattenText(content)
    if (text === undefined) return decision

    // Two failure signals: an isError result, or a trailing non-zero exit
    // marker (failing shell commands are success results by contract). The
    // marker must survive compression as the FINAL line — the model is
    // instructed to check it and the UI's exit-status pill parses it.
    let body = text
    let trailer = ''
    let failing = result.isError
    const exit = EXIT_MARKER.exec(text)
    if (exit !== null && Number(exit[1]) !== 0) {
      failing = true
      body = text.slice(0, exit.index)
      trailer = exit[0]
    }
    if (!failing) return decision

    const compressed = compress(body, maxLines)
    if (compressed === undefined) return decision
    const replaced: ContentBlock[] = [{ type: 'text', text: compressed + trailer }]
    return {
      kind: 'accept',
      content: replaced,
      ...decision.additionalContexts !== undefined ? { additionalContexts: decision.additionalContexts } : {},
    }
  }, { prepend: true })
}
