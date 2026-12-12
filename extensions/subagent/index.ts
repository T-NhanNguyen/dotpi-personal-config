/**
 * Subagent Tool - Delegate tasks to specialized agents
 *
 * Spawns a separate `pi` process for each subagent invocation,
 * giving it an isolated context window.
 *
 * Supports four modes:
 *   - Single: { agent: "name", task: "..." }
 *   - Parallel: { tasks: [{ agent: "name", task: "..." }, ...] }
 *   - Chain: { chain: [{ agent: "name", task: "... {previous} ..." }, ...] }
 *   - Parallel edits: { edits: [{ agent, task, owns, forbidden }, ...] }
 *
 * Uses JSON mode to capture structured output from subagents.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	getAgentDir,
	getMarkdownTheme,
	parseFrontmatter,
	truncateHead,
	withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { type AgentConfig, type AgentScope, discoverAgents } from "./agents.ts";
import { cancelEditProcess, managedEditSpawn } from "./edit-process.ts";
import { editPromptPathPolicy } from "./edit-workspace.ts";
import { agentModelArgs, applyModelPreferences, effectivePreferences, registerModelPicker } from "./model-picker.ts";
import { type EditResult, runParallelEdits } from "./parallel-edits.ts";
import { maskCatalogAgentPrompt, PRELOADED_REFERENCES_HEADING } from "../../prompt-catalog/agent-prompts.ts";

const catalogChildExtension = fileURLToPath(new URL("./catalog-child.ts", import.meta.url));

const MAX_PARALLEL_TASKS = 8;
const MAX_CONCURRENCY = 4;
const COLLAPSED_ITEM_COUNT = 10;
const PER_TASK_OUTPUT_CAP = 50 * 1024;
const TOKEN_REGEX = /\w+|[^\s\w]/g;

function estimateTokens(delta: string): number {
	if (!delta) return 0;
	return delta.match(TOKEN_REGEX)?.length || 1;
}

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

function formatUsageStats(
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
		contextTokens?: number;
		turns?: number;
		tps?: number;
		ttftMs?: number;
	},
	model?: string,
): string {
	const parts: string[] = [];
	if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
	if (usage.contextTokens && usage.contextTokens > 0) {
		parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
	}
	if (usage.tps !== undefined && usage.tps > 0) {
		parts.push(`TPS: ${usage.tps.toFixed(1)} tok/s`);
	}
	if (usage.ttftMs !== undefined) parts.push(`TTFT: ${Math.round(usage.ttftMs)} ms`);
	if (model) parts.push(model);
	return parts.join(" ");
}

function formatToolCall(
	toolName: string,
	args: Record<string, unknown>,
	themeFg: (color: any, text: string) => string,
): string {
	const shortenPath = (p: string) => {
		const home = os.homedir();
		return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
	};

	switch (toolName) {
		case "bash": {
			const command = (args.command as string) || "...";
			const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command;
			return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
		}
		case "read": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const offset = args.offset as number | undefined;
			const limit = args.limit as number | undefined;
			let text = themeFg("accent", filePath);
			if (offset !== undefined || limit !== undefined) {
				const startLine = offset ?? 1;
				const endLine = limit !== undefined ? startLine + limit - 1 : "";
				text += themeFg("warning", `:${startLine}${endLine ? `-${endLine}` : ""}`);
			}
			return themeFg("muted", "read ") + text;
		}
		case "write": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const content = (args.content || "") as string;
			const lines = content.split("\n").length;
			let text = themeFg("muted", "write ") + themeFg("accent", filePath);
			if (lines > 1) text += themeFg("dim", ` (${lines} lines)`);
			return text;
		}
		case "edit": {
			const rawPath = (args.file_path || args.path || "...") as string;
			return themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath));
		}
		case "ls": {
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "ls ") + themeFg("accent", shortenPath(rawPath));
		}
		case "find": {
			const pattern = (args.pattern || "*") as string;
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "find ") + themeFg("accent", pattern) + themeFg("dim", ` in ${shortenPath(rawPath)}`);
		}
		case "grep": {
			const pattern = (args.pattern || "") as string;
			const rawPath = (args.path || ".") as string;
			return (
				themeFg("muted", "grep ") +
				themeFg("accent", `/${pattern}/`) +
				themeFg("dim", ` in ${shortenPath(rawPath)}`)
			);
		}
		default: {
			const argsStr = JSON.stringify(args);
			const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
			return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
		}
	}
}

interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
	tps?: number;
	ttftMs?: number;
	generationMs?: number;
}

interface SingleResult {
	agent: string;
	agentSource: "user" | "project" | "unknown";
	task: string;
	exitCode: number;
	messages: Message[];
	stderr: string;
	usage: UsageStats;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	step?: number;
}

interface SubagentDetails {
	mode: "single" | "parallel" | "chain";
	agentScope: AgentScope;
	projectAgentsDir: string | null;
	results: SingleResult[];
}

interface EditDetails {
	mode: "edits";
	edits: EditResult[];
}

function formatEditHandoff(result: EditResult, index: number, view: "model" | "collapsed" | "expanded"): string {
	const exit = (code: number | null) => code === null ? "not run" : String(code);
	const preview = (text: string, maxBytes: number) => {
		if (view === "expanded") return text;
		const excerpt = truncateHead(text, { maxBytes, maxLines: 8 });
		return excerpt.truncated ? `${excerpt.content} [Truncated; see tool details.]` : text;
	};
	const status = !result.ok ? "failed" : result.retentionWarning ? "succeeded (verified with retained workspace)" : "succeeded";
	return [
		`${index + 1}. ${result.agent}: ${status}`,
		...(view !== "collapsed" ? [`   Task: ${preview(result.task, 512)}`] : []),
		`   Worker exit: ${exit(result.workerExit)}; verify exit: ${exit(result.verifyExit)}; runtime cleanup: ${result.cleanup}`,
		...(result.branch ? [`   Branch: ${result.branch}`] : []),
		...(result.commit ? [`   Commit: ${result.commit}`] : []),
		...(result.worktree ? [`   Worktree: ${result.worktree}`] : []),
		...(result.retentionWarning ? [`   Worktree retention warning: ${preview(result.retentionWarning, 2048)}`] : []),
		...(result.error ? [`   Error: ${preview(result.error, 2048)}`] : []),
		...(result.cleanupError ? [`   Cleanup error: ${preview(result.cleanupError, 2048)}`] : []),
	].join("\n");
}

function editToolResult(text: string, edits: EditResult[] = [], isError = false): AgentToolResult<EditDetails> {
	const output = truncateHead(text);
	return {
		content: [{ type: "text", text: output.truncated ? `${output.content}\n[Truncated; see tool details.]` : text }],
		details: { mode: "edits", edits },
		isError,
	};
}

function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") return part.text;
			}
		}
	}
	return "";
}

function isFailedResult(result: SingleResult): boolean {
	return result.exitCode !== 0 || result.stopReason === "error" || result.stopReason === "aborted";
}

function getResultOutput(result: SingleResult): string {
	if (isFailedResult(result)) {
		return result.errorMessage || result.stderr || getFinalOutput(result.messages) || "(no output)";
	}
	return getFinalOutput(result.messages) || "(no output)";
}

function truncateParallelOutput(output: string): string {
	const byteLength = Buffer.byteLength(output, "utf8");
	if (byteLength <= PER_TASK_OUTPUT_CAP) return output;

	let truncated = output.slice(0, PER_TASK_OUTPUT_CAP);
	while (Buffer.byteLength(truncated, "utf8") > PER_TASK_OUTPUT_CAP) {
		truncated = truncated.slice(0, -1);
	}
	return `${truncated}\n\n[Output truncated: ${byteLength - Buffer.byteLength(truncated, "utf8")} bytes omitted. Full output preserved in tool details.]`;
}

type DisplayItem = { type: "text"; text: string } | { type: "toolCall"; name: string; args: Record<string, any> };

function getDisplayItems(messages: Message[]): DisplayItem[] {
	const items: DisplayItem[] = [];
	for (const msg of messages) {
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") items.push({ type: "text", text: part.text });
				else if (part.type === "toolCall") items.push({ type: "toolCall", name: part.name, args: part.arguments });
			}
		}
	}
	return items;
}

async function mapWithConcurrencyLimit<TIn, TOut>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results: TOut[] = new Array(items.length);
	let nextIndex = 0;
	const workers = new Array(limit).fill(null).map(async () => {
		while (true) {
			const current = nextIndex++;
			if (current >= items.length) return;
			results[current] = await fn(items[current], current);
		}
	});
	await Promise.all(workers);
	return results;
}

async function writePromptToTempFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
	await withFileMutationQueue(filePath, async () => {
		await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	});
	return { dir: tmpDir, filePath };
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}

	return { command: "pi", args };
}

type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;
type PreparedPrompt = { text: string; useCatalogExtension: boolean };
type ManagedLaunchOptions = { env: NodeJS.ProcessEnv; prompt: PreparedPrompt };
const EDIT_PROMPT_INSTALL_HELP = "Edits exclude definitions and references that resolve inside this repository or its linked worktrees, including bundled definitions from this checkout. To use one, install a separate copy outside those worktrees.";

async function prepareAgentPrompt(agent: AgentConfig, allowInstalledPath?: (target: string) => boolean): Promise<PreparedPrompt> {
	let text = maskCatalogAgentPrompt(agent.name, agent.systemPrompt);
	const useCatalogExtension = text !== agent.systemPrompt;
	if (!agent.references?.length) return { text, useCatalogExtension };

	let base = path.dirname(path.resolve(agent.filePath));
	let declaredReference = agent.references[0];
	let resolved = path.resolve(base, declaredReference);
	try {
		// Edit discovery already resolved and read the definition from its canonical path.
		if (!allowInstalledPath) base = path.dirname(await fs.promises.realpath(agent.filePath));
		const seen = new Set<string>();
		const sections: string[] = [];
		for (const ref of agent.references) {
			declaredReference = ref;
			resolved = path.resolve(base, ref);
			if (path.isAbsolute(ref) || ref.includes("://") || ref.startsWith("~")) {
				throw new Error("Reference must be a relative file path (no absolute paths, URLs, or ~ prefixes)");
			}
			const target = await fs.promises.realpath(resolved);
			if (allowInstalledPath && !allowInstalledPath(target)) {
				throw new Error(`Reference resolves inside the edit repository at "${target}". ${EDIT_PROMPT_INSTALL_HELP}`);
			}
			if (!fs.statSync(target).isFile()) throw new Error("Reference is not a regular file");
			if (seen.has(target)) continue;
			const { body } = parseFrontmatter(await fs.promises.readFile(target, "utf-8"));
			seen.add(target);
			sections.push(`### Reference: ${ref}\n${body}\n`);
		}
		text += PRELOADED_REFERENCES_HEADING +
			"These references are already loaded into your context. Do not read them with a tool.\n\n" +
			sections.join("\n");
	} catch (error) {
		throw new Error(`Agent "${agent.name}" reference "${declaredReference}" failed (base: "${base}", resolved path: "${resolved}"): ${error instanceof Error ? error.message : String(error)}`, { cause: error });
	}
	return { text, useCatalogExtension };
}
// Allow the supervisor's 4s tree-stop window before giving up on its close event.
const MANAGED_CANCEL_CLOSE_DEADLINE_MS = 6_000;

async function runSingleAgent(
	defaultCwd: string,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	cwd: string | undefined,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
	managedLaunch?: ManagedLaunchOptions,
): Promise<SingleResult> {
	const agent = agents.find((a) => a.name === agentName);

	if (!agent) {
		const available = agents.map((a) => `"${a.name}"`).join(", ") || "none";
		return {
			agent: agentName,
			agentSource: "unknown",
			task,
			exitCode: 1,
			messages: [],
			stderr: `Unknown agent: "${agentName}". Available agents: ${available}.`,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
			step,
		};
	}

	const args: string[] = ["--mode", "json", "-p", "--no-session"];
	args.push(...agentModelArgs(agent));
	if (agent.tools && agent.tools.length > 0) args.push("--tools", agent.tools.join(","));

	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;
	let retainTmpPrompt = false;

	const currentResult: SingleResult = {
		agent: agentName,
		agentSource: agent.source,
		task,
		exitCode: 0,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		model: agent.model,
		step,
	};

	let ttftStartedAt = Date.now();
	let firstTokenAt: number | undefined;
	let generationStartedAt: number | undefined;
	let currentEstimatedTokens = 0;
	let generatedTokens = 0;
	let generationMs = 0;

	const markToken = (at: number): void => {
		if (firstTokenAt === undefined) firstTokenAt = at;
		if (generationStartedAt === undefined) generationStartedAt = at;
	};

	const updateSpeedStats = (): void => {
		if (firstTokenAt !== undefined) currentResult.usage.ttftMs = firstTokenAt - ttftStartedAt;
		if (generatedTokens > 0 && generationMs > 0) {
			currentResult.usage.generationMs = generationMs;
			currentResult.usage.tps = generatedTokens / (generationMs / 1000);
		}
	};

	const finishMessage = (outputTokens: number | undefined, endedAt: number): void => {
		if (generationStartedAt === undefined) return;
		const tokens = outputTokens && outputTokens > 0 ? outputTokens : currentEstimatedTokens;
		generatedTokens += tokens;
		generationMs += Math.max(endedAt - generationStartedAt, 1);
		generationStartedAt = undefined;
		currentEstimatedTokens = 0;
		updateSpeedStats();
	};

	const emitUpdate = () => {
		if (onUpdate) {
			onUpdate({
				content: [{ type: "text", text: getFinalOutput(currentResult.messages) || "(running...)" }],
				details: makeDetails([currentResult]),
			});
		}
	};

	try {
		if (managedLaunch && signal?.aborted) throw new Error("Subagent was aborted");
		let prompt: PreparedPrompt;
		try {
			prompt = managedLaunch?.prompt ?? await prepareAgentPrompt(agent);
		} catch (error) {
			currentResult.exitCode = 1;
			currentResult.stderr = error instanceof Error ? error.message : String(error);
			return currentResult;
		}
		if (prompt.useCatalogExtension) args.push("--extension", catalogChildExtension);
		if (prompt.text.trim()) {
			const tmp = await writePromptToTempFile(agent.name, prompt.text);
			tmpPromptDir = tmp.dir;
			tmpPromptPath = tmp.filePath;
			args.push("--append-system-prompt", tmpPromptPath);
		}

		if (managedLaunch && signal?.aborted) throw new Error("Subagent was aborted");
		args.push(`Task: ${task}`);
		let wasAborted = false;

		const invocation = getPiInvocation(args);
		const workingDirectory = cwd ?? defaultCwd;
		const launch = managedLaunch
			? { managed: true, child: await managedEditSpawn(invocation.command, invocation.args, { cwd: workingDirectory, env: managedLaunch.env }) } as const
			: { managed: false, child: spawn(invocation.command, invocation.args, {
				cwd: workingDirectory,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
			}) } as const;
		const proc = launch.child;
		const exitCode = await new Promise<number>((resolve) => {
			let buffer = "";

			const processLine = (line: string) => {
				if (!line.trim()) return;
				let event: any;
				try {
					event = JSON.parse(line);
				} catch {
					return;
				}

				const now = Date.now();
				if (event.type === "message_start" && event.message?.role === "user") {
					ttftStartedAt = now;
				}
				if (event.type === "message_start" && event.message?.role === "assistant") {
					generationStartedAt = undefined;
					currentEstimatedTokens = 0;
				}

				if (event.type === "message_update" && event.assistantMessageEvent) {
					const update = event.assistantMessageEvent;
					if (update.type === "text_start" || update.type === "thinking_start" || update.type === "toolcall_start") {
						markToken(now);
					} else if (
						update.type === "text_delta" ||
						update.type === "thinking_delta" ||
						update.type === "toolcall_delta"
					) {
						const tokens = estimateTokens(update.delta ?? "");
						if (tokens > 0) {
							markToken(now);
							currentEstimatedTokens += tokens;
						}
					}
				}

				if (event.type === "message_end" && event.message) {
					const msg = event.message as Message;
					currentResult.messages.push(msg);

					if (msg.role === "assistant") {
						currentResult.usage.turns++;
						const usage = msg.usage;
						if (usage) {
							currentResult.usage.input += usage.input || 0;
							currentResult.usage.output += usage.output || 0;
							currentResult.usage.cacheRead += usage.cacheRead || 0;
							currentResult.usage.cacheWrite += usage.cacheWrite || 0;
							currentResult.usage.cost += usage.cost?.total || 0;
							currentResult.usage.contextTokens = usage.totalTokens || 0;
						}
						finishMessage(msg.usage?.output, now);
						if (!currentResult.model && msg.model) currentResult.model = msg.model;
						if (msg.stopReason) currentResult.stopReason = msg.stopReason;
						if (msg.errorMessage) currentResult.errorMessage = msg.errorMessage;
					}
					emitUpdate();
				}

				if (event.type === "tool_result_end" && event.message) {
					currentResult.messages.push(event.message as Message);
					emitUpdate();
				}
			};

			const onStdout = (data: Buffer) => {
				buffer += data.toString();
				const lines = buffer.split("\n");
				buffer = lines.pop() || "";
				for (const line of lines) processLine(line);
			};
			const onStderr = (data: Buffer) => {
				currentResult.stderr += data.toString();
			};

			proc.stdout.on("data", onStdout);
			proc.stderr.on("data", onStderr);

			if (!launch.managed) {
				// Legacy callers resolve on spawn error or close, not on supervisor status.
				proc.on("close", (code) => {
					if (buffer.trim()) processLine(buffer);
					resolve(code ?? 0);
				});
				proc.on("error", () => {
					resolve(1);
				});
				if (signal) {
					const killProc = () => {
						wasAborted = true;
						proc.kill("SIGTERM");
						setTimeout(() => {
							if (!proc.killed) proc.kill("SIGKILL");
						}, 5000);
					};
					if (signal.aborted) killProc();
					else signal.addEventListener("abort", killProc, { once: true });
				}
				return;
			}

			const child = launch.child;
			let managedCloseTimer: ReturnType<typeof setTimeout> | undefined;
			let processError: string | undefined;
			const cancel = () => {
				wasAborted = true;
				managedCloseTimer = setTimeout(() => {
					// Leave the guard to the supervisor and lifecycle recovery. The
					// workload may not yet have read the prompt, even after cancellation.
					retainTmpPrompt = true;
					cleanupManagedListeners();
					child.stdin.destroy();
					child.stdout.destroy();
					child.stderr.destroy();
					child.unref();
					const promptNote = tmpPromptPath ? `; retained prompt file ${tmpPromptPath}` : "";
					currentResult.errorMessage = `Subagent was aborted; supervisor close could not be confirmed${promptNote}`;
					resolve(130);
				}, MANAGED_CANCEL_CLOSE_DEADLINE_MS);
				cancelEditProcess(child);
			};
			const onError = (error: Error) => {
				processError = `Subagent process error: ${error.message}`;
			};
			const cleanupManagedListeners = () => {
				clearTimeout(managedCloseTimer);
				signal?.removeEventListener("abort", cancel);
				proc.stdout.off("data", onStdout);
				proc.stderr.off("data", onStderr);
				proc.off("error", onError);
				proc.off("close", onClose);
			};
			const onClose = (code: number | null, terminationSignal: NodeJS.Signals | null) => {
				cleanupManagedListeners();
				if (buffer.trim()) processLine(buffer);
				if (wasAborted || processError) {
					currentResult.errorMessage = processError ?? "Subagent was aborted";
					resolve(wasAborted ? 130 : Math.max(code ?? 1, 1));
				} else if (terminationSignal) {
					currentResult.errorMessage = `Subagent terminated by ${terminationSignal}`;
					resolve(128 + (os.constants.signals[terminationSignal] ?? 0));
				} else {
					resolve(code !== null && code >= 0 ? code : 1);
				}
			};

			proc.on("error", onError);
			proc.once("close", onClose);
			if (signal?.aborted) cancel();
			else signal?.addEventListener("abort", cancel, { once: true });
		});

		currentResult.exitCode = exitCode;
		if (wasAborted && !launch.managed) throw new Error("Subagent was aborted");
		return currentResult;
	} finally {
		if (tmpPromptPath && !retainTmpPrompt)
			try {
				fs.unlinkSync(tmpPromptPath);
			} catch {
				/* ignore */
			}
		if (tmpPromptDir && !retainTmpPrompt)
			try {
				fs.rmdirSync(tmpPromptDir);
			} catch {
				/* ignore */
			}
	}
}

const TaskItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task to delegate to the agent" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
});

const ChainItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
});

const EditItem = Type.Object({
	agent: Type.String({ minLength: 1, description: "Name of an installed user or bundled agent; project-local agents are not supported in edits" }),
	task: Type.String({ minLength: 1, description: "Feature-edit task for the worker" }),
	owns: Type.Array(Type.String(), { minItems: 1, description: "Exclusive repo-relative files or directories (no globs)" }),
	forbidden: Type.Array(Type.String(), { description: "Excluded repo-relative files or directories (no globs); may be empty" }),
}, { additionalProperties: false });

const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Which agent directories to search. Default: "user". Edits reject project-local agent selections.',
	default: "user",
});

const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" })),
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Array of {agent, task} for parallel execution" })),
	chain: Type.Optional(Type.Array(ChainItem, { description: "Array of {agent, task} for sequential execution" })),
	edits: Type.Optional(Type.Array(EditItem, {
		minItems: 1,
		maxItems: MAX_PARALLEL_TASKS,
		description: "Opt-in parallel worktree edits in the trusted session repository; omit agent, task, tasks, chain, and cwd.",
	})),
	agentScope: Type.Optional(AgentScopeSchema),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({ description: "Prompt before running project-local agents in legacy modes. Default: true.", default: true }),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process (single mode)" })),
});

function mixesEditAndLegacyArguments(args: object): boolean {
	return Object.hasOwn(args, "edits") &&
		["agent", "task", "tasks", "chain", "cwd"].some((key) => Object.hasOwn(args, key));
}

const EDIT_EXCLUSIVITY_ERROR = "Provide edits without agent, task, tasks, chain, or cwd (even if empty).";

export default function (pi: ExtensionAPI) {
	registerModelPicker(pi);
	pi.registerTool<typeof SubagentParams, SubagentDetails | EditDetails>({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate tasks to specialized subagents with isolated context.",
			"Modes: single (agent + task), parallel (tasks array; not read-only), chain (sequential with {previous} placeholder), or edits (trusted Git worktrees and committed recipe; no cwd).",
			`Default agent scope is "user" (from ${path.join(getAgentDir(), "agents")} with bundled agents as fallback).`,
			`Only legacy modes can run project-local agents in ${CONFIG_DIR_NAME}/agents with agentScope: "both" (or "project").`,
		].join(" "),
		promptGuidelines: [
			'Use the subagent tool with agent "explore" for nontrivial read-only repository discovery before planning or editing, especially to locate unfamiliar code, trace behavior across files, or find conventions and tests.',
			'Do not use the subagent tool for simple lookups with a known file or symbol, work requiring writes or decisions, or research already established in the current context. Explore returns evidence only; use its findings to decide or implement.',
		],
		parameters: SubagentParams,
		prepareArguments(args) {
			// Pi can drop null optional inputs during coercion. Reject mixed modes before that.
			if (args && typeof args === "object" && mixesEditAndLegacyArguments(args)) {
				throw new Error(EDIT_EXCLUSIVITY_ERROR);
			}
			return args as Static<typeof SubagentParams>;
		},

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const editTasks = params.edits;
			if (mixesEditAndLegacyArguments(params)) return editToolResult(EDIT_EXCLUSIVITY_ERROR, [], true);
			if (editTasks && (editTasks.length === 0 || editTasks.length > MAX_PARALLEL_TASKS)) {
				return editToolResult(`Provide 1–${MAX_PARALLEL_TASKS} edit tasks.`, [], true);
			}
			if (editTasks && ctx.isProjectTrusted?.() !== true) {
				return editToolResult(
					"Parallel edits requires Pi project trust for the session repository. Start a Pi session at its root and trust the project before retrying.",
					[], true,
				);
			}

			const editSignal = editTasks ? signal ?? ctx.signal ?? new AbortController().signal : undefined;
			let allowInstalledPath: ((target: string) => boolean) | undefined;
			if (editSignal) {
				try {
					editSignal.throwIfAborted();
					allowInstalledPath = await editPromptPathPolicy(ctx.cwd);
					editSignal.throwIfAborted();
				} catch (error) {
					return editToolResult(`Parallel edits stopped: ${error instanceof Error ? error.message : String(error)}`, [], true);
				}
			}
			const agentScope: AgentScope = params.agentScope ?? "user";
			const discovery = discoverAgents(ctx.cwd, agentScope, allowInstalledPath);
			if (editTasks) {
				const names = [...new Set(editTasks.map(({ agent }) => agent))];
				const projectAgents = discovery.agents.filter(({ name, source }) => source === "project" && names.includes(name));
				if (projectAgents.length > 0) {
					const blocked = projectAgents.map(({ name }) => JSON.stringify(name)).join(", ");
					return editToolResult(`Parallel edits cannot use project-local agents: ${blocked}. Use an installed user or bundled agent with agentScope: "user".`, [], true);
				}
				const unknownNames = names.filter((name) => !discovery.agents.some((agent) => agent.name === name));
				if (unknownNames.length > 0) {
					const available = discovery.agents.filter(({ source }) => source === "user").map(({ name }) => name).join(", ") || "none";
					return editToolResult(`Unknown edit agent(s): ${unknownNames.map((name) => JSON.stringify(name)).join(", ")}. ${EDIT_PROMPT_INSTALL_HELP} Available agents: ${available}.`, [], true);
				}
			}
			const requestedNames = new Set([
				...(params.agent ? [params.agent] : []),
				...(params.tasks ?? []).map((item) => item.agent),
				...(params.chain ?? []).map((item) => item.agent),
				...(editTasks ?? []).map((item) => item.agent),
			]);
			await ctx.modelRegistry.refresh();
			const preferences = effectivePreferences(ctx, discovery.agents).preferences;
			const agents = applyModelPreferences(discovery.agents, preferences, ctx.modelRegistry.getAll(), requestedNames);
			const confirmProjectAgents = params.confirmProjectAgents ?? true;

			const hasChain = (params.chain?.length ?? 0) > 0;
			const hasTasks = (params.tasks?.length ?? 0) > 0;
			const hasSingle = Boolean(params.agent && params.task);
			const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle);

			const makeDetails =
				(mode: "single" | "parallel" | "chain") =>
				(results: SingleResult[]): SubagentDetails => ({
					mode,
					agentScope,
					projectAgentsDir: discovery.projectAgentsDir,
					results,
				});

			if (!editTasks && modeCount !== 1) {
				const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
				return {
					content: [
						{
							type: "text",
							text: `Invalid parameters. Provide exactly one mode.\nAvailable agents: ${available}`,
						},
					],
					details: makeDetails("single")([]),
				};
			}

			if (!editTasks && (agentScope === "project" || agentScope === "both") && confirmProjectAgents && ctx.hasUI) {
				const requestedAgentNames = new Set<string>();
				if (params.chain) for (const step of params.chain) requestedAgentNames.add(step.agent);
				if (params.tasks) for (const t of params.tasks) requestedAgentNames.add(t.agent);
				if (params.agent) requestedAgentNames.add(params.agent);

				const projectAgentsRequested = Array.from(requestedAgentNames)
					.map((name) => agents.find((a) => a.name === name))
					.filter((a): a is AgentConfig => a?.source === "project");

				if (projectAgentsRequested.length > 0) {
					const names = projectAgentsRequested.map((a) => a.name).join(", ");
					const dir = discovery.projectAgentsDir ?? "(unknown)";
					const ok = await ctx.ui.confirm(
						"Run project-local agents?",
						`Agents: ${names}\nSource: ${dir}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
					);
					if (!ok) {
						const message = "Canceled: project-local agents not approved.";
						return {
							content: [{ type: "text", text: message }],
							details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single")([]),
						};
					}
				}
			}

			if (editTasks && editSignal && allowInstalledPath) {
				try {
					// Freeze all selected prompts before setup can change any of their inputs.
					const prompts = new Map<string, PreparedPrompt>();
					for (const agent of agents) {
						if (!requestedNames.has(agent.name)) continue;
						editSignal.throwIfAborted();
						prompts.set(agent.name, await prepareAgentPrompt(agent, allowInstalledPath));
					}
					editSignal.throwIfAborted();
					onUpdate?.(editToolResult(`Running ${editTasks.length} isolated edit task(s)…`));
					const edits = await runParallelEdits(ctx.cwd, editTasks, editSignal, async (edit, dir, env, workerSignal) => {
						const brief = [
							edit.task,
							"Parallel edit constraints: Work only in the provided worktree.",
							`Owned paths (the only paths you may modify): ${JSON.stringify(edit.owns)}`,
							`Forbidden paths (do not modify): ${JSON.stringify(edit.forbidden)}`,
							"Do not commit or switch branches/worktrees. Leave your changes for the controller to audit, verify and snapshot.",
							"Run subprocesses in the foreground and wait for them to exit; do not detach or leave background jobs running.",
						].join("\n\n");
						try {
							const prompt = prompts.get(edit.agent);
							if (!prompt) throw new Error(`Missing prepared prompt for edit agent "${edit.agent}"`);
							const result = await runSingleAgent(
								dir, agents, edit.agent, brief, undefined, undefined, workerSignal, undefined, makeDetails("single"), { env, prompt },
							);
							if (!isFailedResult(result)) return { exitCode: 0 };
							return { exitCode: result.exitCode || 1, error: getResultOutput(result) };
						} catch (error) {
							return {
								exitCode: workerSignal?.aborted ? 130 : 1,
								error: error instanceof Error ? error.message : String(error),
							};
						}
					});
					const passed = edits.filter(({ ok }) => ok).length;
					const handoff = [`Parallel edits: ${passed}/${edits.length} succeeded. Nothing was merged.`,
						...edits.map((edit, index) => formatEditHandoff(edit, index, "model"))];
					return editToolResult(handoff.join("\n\n"), edits, passed !== edits.length);
				} catch (error) {
					return editToolResult(`Parallel edits stopped: ${error instanceof Error ? error.message : String(error)}`, [], true);
				}
			}

			if (params.chain && params.chain.length > 0) {
				const results: SingleResult[] = [];
				let previousOutput = "";

				for (let i = 0; i < params.chain.length; i++) {
					const step = params.chain[i];
					const taskWithContext = step.task.replace(/\{previous\}/g, previousOutput);

					// Create update callback that includes all previous results
					const chainUpdate: OnUpdateCallback | undefined = onUpdate
						? (partial) => {
								// Combine completed results with current streaming result
								const currentResult = partial.details?.results[0];
								if (currentResult) {
									const allResults = [...results, currentResult];
									onUpdate({
										content: partial.content,
										details: makeDetails("chain")(allResults),
									});
								}
							}
						: undefined;

					const result = await runSingleAgent(
						ctx.cwd,
						agents,
						step.agent,
						taskWithContext,
						step.cwd,
						i + 1,
						signal,
						chainUpdate,
						makeDetails("chain"),
					);
					results.push(result);

					const isError = isFailedResult(result);
					if (isError) {
						const errorMsg = getResultOutput(result);
						return {
							content: [{ type: "text", text: `Chain stopped at step ${i + 1} (${step.agent}): ${errorMsg}` }],
							details: makeDetails("chain")(results),
							isError: true,
						};
					}
					previousOutput = getFinalOutput(result.messages);
				}
				return {
					content: [{ type: "text", text: getFinalOutput(results[results.length - 1].messages) || "(no output)" }],
					details: makeDetails("chain")(results),
				};
			}

			if (params.tasks && params.tasks.length > 0) {
				if (params.tasks.length > MAX_PARALLEL_TASKS)
					return {
						content: [
							{
								type: "text",
								text: `Too many parallel tasks (${params.tasks.length}). Max is ${MAX_PARALLEL_TASKS}.`,
							},
						],
						details: makeDetails("parallel")([]),
					};

				// Track all results for streaming updates
				const allResults: SingleResult[] = new Array(params.tasks.length);

				// Initialize placeholder results
				for (let i = 0; i < params.tasks.length; i++) {
					allResults[i] = {
						agent: params.tasks[i].agent,
						agentSource: "unknown",
						task: params.tasks[i].task,
						exitCode: -1, // -1 = still running
						messages: [],
						stderr: "",
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
					};
				}

				const emitParallelUpdate = () => {
					if (onUpdate) {
						const running = allResults.filter((r) => r.exitCode === -1).length;
						const done = allResults.filter((r) => r.exitCode !== -1).length;
						onUpdate({
							content: [
								{ type: "text", text: `Parallel: ${done}/${allResults.length} done, ${running} running...` },
							],
							details: makeDetails("parallel")([...allResults]),
						});
					}
				};

				const results = await mapWithConcurrencyLimit(params.tasks, MAX_CONCURRENCY, async (t, index) => {
					const result = await runSingleAgent(
						ctx.cwd,
						agents,
						t.agent,
						t.task,
						t.cwd,
						undefined,
						signal,
						// Per-task update callback
						(partial) => {
							if (partial.details?.results[0]) {
								allResults[index] = partial.details.results[0];
								emitParallelUpdate();
							}
						},
						makeDetails("parallel"),
					);
					allResults[index] = result;
					emitParallelUpdate();
					return result;
				});

				const successCount = results.filter((r) => !isFailedResult(r)).length;
				const summaries = results.map((r) => {
					const output = truncateParallelOutput(getResultOutput(r));
					const status = isFailedResult(r)
						? `failed${r.stopReason && r.stopReason !== "end" ? ` (${r.stopReason})` : ""}`
						: "completed";
					return `### [${r.agent}] ${status}\n\n${output}`;
				});
				return {
					content: [
						{
							type: "text",
							text: `Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join("\n\n---\n\n")}`,
						},
					],
					details: makeDetails("parallel")(results),
				};
			}

			if (params.agent && params.task) {
				const result = await runSingleAgent(
					ctx.cwd,
					agents,
					params.agent,
					params.task,
					params.cwd,
					undefined,
					signal,
					onUpdate,
					makeDetails("single"),
				);
				const isError = isFailedResult(result);
				if (isError) {
					const errorMsg = getResultOutput(result);
					return {
						content: [{ type: "text", text: `Agent ${result.stopReason || "failed"}: ${errorMsg}` }],
						details: makeDetails("single")([result]),
						isError: true,
					};
				}
				return {
					content: [{ type: "text", text: getFinalOutput(result.messages) || "(no output)" }],
					details: makeDetails("single")([result]),
				};
			}

			const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
			return {
				content: [{ type: "text", text: `Invalid parameters. Available agents: ${available}` }],
				details: makeDetails("single")([]),
			};
		},

		renderCall(args, theme, _context) {
			const scope: AgentScope = args.agentScope ?? "user";
			if (args.edits) {
				return new Text(theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `edits (${args.edits.length} tasks)`) + theme.fg("muted", ` [${scope}; user/bundled agents only]`), 0, 0);
			}
			if (args.chain && args.chain.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `chain (${args.chain.length} steps)`) +
					theme.fg("muted", ` [${scope}]`);
				for (let i = 0; i < Math.min(args.chain.length, 3); i++) {
					const step = args.chain[i];
					// Clean up {previous} placeholder for display
					const cleanTask = step.task.replace(/\{previous\}/g, "").trim();
					const preview = cleanTask.length > 40 ? `${cleanTask.slice(0, 40)}...` : cleanTask;
					text +=
						"\n  " +
						theme.fg("muted", `${i + 1}.`) +
						" " +
						theme.fg("accent", step.agent) +
						theme.fg("dim", ` ${preview}`);
				}
				if (args.chain.length > 3) text += `\n  ${theme.fg("muted", `... +${args.chain.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			if (args.tasks && args.tasks.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `parallel (${args.tasks.length} tasks)`) +
					theme.fg("muted", ` [${scope}]`);
				for (const t of args.tasks.slice(0, 3)) {
					const preview = t.task.length > 40 ? `${t.task.slice(0, 40)}...` : t.task;
					text += `\n  ${theme.fg("accent", t.agent)}${theme.fg("dim", ` ${preview}`)}`;
				}
				if (args.tasks.length > 3) text += `\n  ${theme.fg("muted", `... +${args.tasks.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			const agentName = args.agent || "...";
			const preview = args.task ? (args.task.length > 60 ? `${args.task.slice(0, 60)}...` : args.task) : "...";
			let text =
				theme.fg("toolTitle", theme.bold("subagent ")) +
				theme.fg("accent", agentName) +
				theme.fg("muted", ` [${scope}]`);
			text += `\n  ${theme.fg("dim", preview)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme, context) {
			const details = result.details as SubagentDetails | EditDetails | undefined;
			if (details?.mode === "edits" && details.edits.length > 0) {
				const passed = details.edits.filter(({ ok }) => ok).length;
				const header = theme.fg(passed === details.edits.length ? "success" : "error",
					`Parallel edits: ${passed}/${details.edits.length} succeeded. Nothing was merged.`);
				const handoffs = details.edits.map((edit, index) =>
					theme.fg(edit.ok ? "toolOutput" : "error", formatEditHandoff(edit, index, expanded ? "expanded" : "collapsed")));
				return new Text([header, ...handoffs,
					...(expanded ? [] : [context.keyHint("app.tools.expand", "show task briefs and full diagnostics")]),
				].join("\n\n"), 0, 0);
			}
			if (!details || details.mode === "edits" || details.results.length === 0) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
			}

			const mdTheme = getMarkdownTheme();

			const renderDisplayItems = (items: DisplayItem[], limit?: number) => {
				const toShow = limit ? items.slice(-limit) : items;
				const skipped = limit && items.length > limit ? items.length - limit : 0;
				let text = "";
				if (skipped > 0) text += theme.fg("muted", `... ${skipped} earlier items\n`);
				for (const item of toShow) {
					if (item.type === "text") {
						const preview = expanded ? item.text : item.text.split("\n").slice(0, 3).join("\n");
						text += `${theme.fg("toolOutput", preview)}\n`;
					} else {
						text += `${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}\n`;
					}
				}
				return text.trimEnd();
			};

			if (details.mode === "single" && details.results.length === 1) {
				const r = details.results[0];
				const isError = isFailedResult(r);
				const icon = isError ? theme.fg("error", "✗") : theme.fg("success", "✓");
				const displayItems = getDisplayItems(r.messages);
				const finalOutput = getFinalOutput(r.messages);

				if (expanded) {
					const container = new Container();
					let header = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
					if (isError && r.stopReason) header += ` ${theme.fg("error", `[${r.stopReason}]`)}`;
					container.addChild(new Text(header, 0, 0));
					if (isError && r.errorMessage)
						container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
					container.addChild(new Text(theme.fg("dim", r.task), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Output ───"), 0, 0));
					if (displayItems.length === 0 && !finalOutput) {
						container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
					} else {
						for (const item of displayItems) {
							if (item.type === "toolCall")
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
						}
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}
					}
					const usageStr = formatUsageStats(r.usage, r.model);
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
					}
					return container;
				}

				let text = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
				if (isError && r.stopReason) text += ` ${theme.fg("error", `[${r.stopReason}]`)}`;
				if (isError && r.errorMessage) text += `\n${theme.fg("error", `Error: ${r.errorMessage}`)}`;
				else if (displayItems.length === 0) text += `\n${theme.fg("muted", "(no output)")}`;
				else {
					text += `\n${renderDisplayItems(displayItems, COLLAPSED_ITEM_COUNT)}`;
					if (displayItems.length > COLLAPSED_ITEM_COUNT) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				}
				const usageStr = formatUsageStats(r.usage, r.model);
				if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
				return new Text(text, 0, 0);
			}

			const aggregateUsage = (results: SingleResult[]): UsageStats => {
				const total: UsageStats = {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					cost: 0,
					contextTokens: 0,
					turns: 0,
				};
				let generationMs = 0;
				let ttftTotal = 0;
				let ttftCount = 0;

				for (const r of results) {
					total.input += r.usage.input;
					total.output += r.usage.output;
					total.cacheRead += r.usage.cacheRead;
					total.cacheWrite += r.usage.cacheWrite;
					total.cost += r.usage.cost;
					total.turns += r.usage.turns;
					generationMs += r.usage.generationMs ?? 0;
					if (r.usage.ttftMs !== undefined) {
						ttftTotal += r.usage.ttftMs;
						ttftCount++;
					}
				}

				if (generationMs > 0 && total.output > 0) {
					total.generationMs = generationMs;
					total.tps = total.output / (generationMs / 1000);
				}
				if (ttftCount > 0) total.ttftMs = ttftTotal / ttftCount;
				return total;
			};

			if (details.mode === "chain") {
				const successCount = details.results.filter((r) => r.exitCode === 0).length;
				const icon = successCount === details.results.length ? theme.fg("success", "✓") : theme.fg("error", "✗");

				if (expanded) {
					const container = new Container();
					container.addChild(
						new Text(
							icon +
								" " +
								theme.fg("toolTitle", theme.bold("chain ")) +
								theme.fg("accent", `${successCount}/${details.results.length} steps`),
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon = r.exitCode === 0 ? theme.fg("success", "✓") : theme.fg("error", "✗");
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = getFinalOutput(r.messages);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(
								`${theme.fg("muted", `─── Step ${r.step}: `) + theme.fg("accent", r.agent)} ${rIcon}`,
								0,
								0,
							),
						);
						container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));

						// Show tool calls
						for (const item of displayItems) {
							if (item.type === "toolCall") {
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
							}
						}

						// Show final output as markdown
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}

						const stepUsage = formatUsageStats(r.usage, r.model);
						if (stepUsage) container.addChild(new Text(theme.fg("dim", stepUsage), 0, 0));
					}

					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed view
				let text =
					icon +
					" " +
					theme.fg("toolTitle", theme.bold("chain ")) +
					theme.fg("accent", `${successCount}/${details.results.length} steps`);
				for (const r of details.results) {
					const rIcon = r.exitCode === 0 ? theme.fg("success", "✓") : theme.fg("error", "✗");
					const displayItems = getDisplayItems(r.messages);
					text += `\n\n${theme.fg("muted", `─── Step ${r.step}: `)}${theme.fg("accent", r.agent)} ${rIcon}`;
					if (displayItems.length === 0) text += `\n${theme.fg("muted", "(no output)")}`;
					else text += `\n${renderDisplayItems(displayItems, 5)}`;
				}
				const usageStr = formatUsageStats(aggregateUsage(details.results));
				if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			if (details.mode === "parallel") {
				const running = details.results.filter((r) => r.exitCode === -1).length;
				const successCount = details.results.filter((r) => r.exitCode !== -1 && !isFailedResult(r)).length;
				const failCount = details.results.filter((r) => r.exitCode !== -1 && isFailedResult(r)).length;
				const isRunning = running > 0;
				const icon = isRunning
					? theme.fg("warning", "⏳")
					: failCount > 0
						? theme.fg("warning", "◐")
						: theme.fg("success", "✓");
				const status = isRunning
					? `${successCount + failCount}/${details.results.length} done, ${running} running`
					: `${successCount}/${details.results.length} tasks`;

				if (expanded && !isRunning) {
					const container = new Container();
					container.addChild(
						new Text(
							`${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`,
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon = isFailedResult(r) ? theme.fg("error", "✗") : theme.fg("success", "✓");
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = getFinalOutput(r.messages);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(`${theme.fg("muted", "─── ") + theme.fg("accent", r.agent)} ${rIcon}`, 0, 0),
						);
						container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));

						// Show tool calls
						for (const item of displayItems) {
							if (item.type === "toolCall") {
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
							}
						}

						// Show final output as markdown
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}

						const taskUsage = formatUsageStats(r.usage, r.model);
						if (taskUsage) container.addChild(new Text(theme.fg("dim", taskUsage), 0, 0));
					}

					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed view (or still running)
				let text = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`;
				for (const r of details.results) {
					const rIcon =
						r.exitCode === -1
							? theme.fg("warning", "⏳")
							: isFailedResult(r)
								? theme.fg("error", "✗")
								: theme.fg("success", "✓");
					const displayItems = getDisplayItems(r.messages);
					text += `\n\n${theme.fg("muted", "─── ")}${theme.fg("accent", r.agent)} ${rIcon}`;
					if (displayItems.length === 0)
						text += `\n${theme.fg("muted", r.exitCode === -1 ? "(running...)" : "(no output)")}`;
					else text += `\n${renderDisplayItems(displayItems, 5)}`;
				}
				if (!isRunning) {
					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				}
				if (!expanded) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			const text = result.content[0];
			return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
		},
	});
}
