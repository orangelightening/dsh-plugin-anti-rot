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
import type { Context } from '@deepseek-ai/cordis';
/** Plugin config. */
export interface Config {
    /** Maximum message lines kept in a compressed error payload. */
    maxLines: number;
}
/** Cordis plugin name used by loader diagnostics. */
export declare const name = "anti-rot";
/** Require the tool registry: its `tools/post-execute` waterfall is the extension point. */
export declare const inject: string[];
export declare function apply(ctx: Context, config: Config): void;
