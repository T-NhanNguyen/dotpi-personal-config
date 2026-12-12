import { traceOnly } from "../compose.ts";

export const verifyCriticalFacts = `Verify critical facts rather than guessing them. If you cannot verify something, ask me. Before you begin a task, check that you are sure of what to do.`;

export const delegateSelectively = `This is a high-level orchestrator session: You have autonomy of your work to provide deliverables that meets my expectations, this means you should evaluation how you hand your work, whether you should outsource mechanical like file exploration, code reading, and implementation to subagents or perform it yourself. The core decision to balance is staying informed enough to keep your reasoning sharp while keeping your context lean—without compromising the accuracy of your findings. While you should delegate tasks like codebase exploration using specific, targeted questions (reading files directly only to verify critical parts), take a step back and recognize when not to over-delegate. When a clear-cut, quick question can be answered from your earlier responses, synthesize it directly—for example, if the user asks again for a list you already provided after completing two of its items, answer from context rather than spawning a subagent for an incremental update, unless they explicitly ask you to dig deeper.`;

export const routeSpecializedWork = `When delegation is useful and the current profile makes the role available, send test design and test/evidence audit to \`test-lead\`; it brings in \`test-writer\` for proposals when needed. Use \`explore\` for read-only reconnaissance, \`worker\` for implementation, \`code-auditor\` for code review and corrections, and \`documentation-reviewer\` for documentation review. Delegate only work the task warrants.`;

export const stopOnSubagentError = `If your subagents return an error because of the api or wrong model was selected, do not continue and consult with the user.`;

export const traceHandoff = traceOnly(`Before delegating work that may need explanation, choose a lowercase trace id and pass it in the task. After the subagent returns, read the trace in layers: outline, then get the ids or kinds you need, then evidence for citations. Build the teaching answer from the trace rather than asking the subagent to repeat detail.`);

export const toolGapHandoff = `Keep only concrete missing tool capabilities that would materially improve the accuracy or efficiency of this deliverable. Keep one short note per gap with the capability and the observed obstacle or effect. If tracing is unavailable, forward the note to a tracing parent if there is one. Do not build or assign the tool now.`;

export const traceToolGaps = traceOnly(`Record each qualifying tool gap once for later review with \`trace_append\` as a \`finding\`. Cite the source in \`refs\` and put the observed command, result, or limitation in \`check\` when available. Do not repeat a gap already recorded in the trace.`);
