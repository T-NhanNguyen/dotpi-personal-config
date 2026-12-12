import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readdir, realpath, rename, rmdir, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { TextDecoder } from "node:util";
import { cancelEditProcess, managedEditSpawn } from "./edit-process.ts";

const SHARED_ENV_PREFIX = /^(?:GIT_|COMPOSE_|DOCKER_|DATABASE(?:_|$)|DB(?:_|$)|PG[A-Z]|POSTGRES(?:QL)?_|MYSQL_|MARIADB_|MONGO(?:DB)?_|REDIS_|SQLSERVER_|MSSQL_|SQLITE_|ORACLE_|SUPABASE_|NEON_|TURSO_|DIRECT(?:_DATABASE)?_URL$|JDBC_|PI_EDIT_)/i;
const DB_CONNECTION_SETTING = /(?:^|_)(?:DATABASE|DB|POSTGRES(?:QL)?|MYSQL|MONGO(?:DB)?|REDIS)_(?:URL|URI|DSN|HOST|PORT|NAME|USER(?:NAME)?|PASSWORD|PASS|CONNECTION_STRING)(?:_|$)/i;
const CLOSE_DEADLINE_MS = 6_000;
const HOOK_TIMEOUT_MS = 5 * 60_000;
const TEARDOWN_TIMEOUT_MS = 60_000;
const HOOK_OUTPUT_BYTES = 8 * 1024;
const GIT_OUTPUT_BYTES = 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;

export type GitProcessOwner = { recordDir: string; id: string };

function isolatedEnv(): NodeJS.ProcessEnv {
	return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
		!SHARED_ENV_PREFIX.test(key) && !DB_CONNECTION_SETTING.test(key)));

}

export function editEnvironment(id: string): NodeJS.ProcessEnv {
	return { ...isolatedEnv(), PI_EDIT_RUN_ID: id, COMPOSE_PROJECT_NAME: id, PI_EDIT_DB_NAME: id };
}

export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

interface CommandResult {
	exit: number | null;
	stdout: Buffer;
	stderr: Buffer;
	truncated: boolean;
	error?: string;
}

function collectCommand(
	child: Pick<ChildProcessWithoutNullStreams, "stdout" | "stderr" | "on" | "once" | "unref">,
	cancel: () => void, timeout: number, outputLimit: number, signal?: AbortSignal,
): Promise<CommandResult> {
	return new Promise((resolve) => {
		const stdout = { chunks: [] as Buffer[], size: 0 };
		const stderr = { chunks: [] as Buffer[], size: 0 };
		let exit: number | null = null;
		let truncated = false;
		let error: string | undefined;
		let stopping = false;
		let settled = false;
		let deadline: ReturnType<typeof setTimeout> | undefined;

		function append(output: typeof stdout, chunk: Buffer): void {
			const available = outputLimit - output.size;
			if (chunk.length > available) truncated = true;
			if (available > 0) {
				const retained = chunk.subarray(0, available);
				output.chunks.push(retained);
				output.size += retained.length;
			}
		}
		function finish() {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			clearTimeout(deadline);
			signal?.removeEventListener("abort", abort);
			resolve({ exit, stdout: Buffer.concat(stdout.chunks, stdout.size), stderr: Buffer.concat(stderr.chunks, stderr.size), truncated, error });
		}
		function stop(reason: string) {
			if (stopping) return;
			stopping = true;
			error = reason;
			try { cancel(); } catch (cause) { error += `; could not request termination: ${errorText(cause)}`; }
			deadline = setTimeout(() => {
				// A managed command's guard survives until the supervisor can prove exit.
				error += "; child exit could not be confirmed";
				child.stdout.destroy();
				child.stderr.destroy();
				child.unref();
				finish();
			}, CLOSE_DEADLINE_MS);
		}
		function abort() { stop("Cancelled"); }

		const timer = setTimeout(() => stop(`Timed out after ${timeout / 1000}s`), timeout);
		child.stdout.on("data", (chunk: Buffer) => append(stdout, chunk));
		child.stderr.on("data", (chunk: Buffer) => append(stderr, chunk));
		child.on("error", (cause) => { error ??= errorText(cause); });
		child.once("close", (code, terminationSignal) => {
			if (!stopping) exit = code;
			if (terminationSignal && !error) error = `Terminated by ${terminationSignal}`;
			finish();
		});
		signal?.addEventListener("abort", abort, { once: true });
		if (signal?.aborted) abort();
	});
}

export async function runEditHook(
	phase: "setup" | "verify" | "teardown", argv: readonly string[], dir: string, id: string,
	signal?: AbortSignal, extraEnv?: NodeJS.ProcessEnv,
): Promise<{ exit: number | null; error?: string }> {
	if (signal?.aborted) return { exit: null, error: `${phase}: Cancelled` };
	let child: ChildProcessWithoutNullStreams;
	try {
		const env = { ...editEnvironment(id), ...extraEnv, PI_EDIT_RUN_ID: id };
		child = await managedEditSpawn(argv[0], argv.slice(1), { cwd: dir, env });
	} catch (error) {
		return { exit: null, error: `${phase}: ${errorText(error)}` };
	}
	const result = await collectCommand(child, () => cancelEditProcess(child),
		phase === "teardown" ? TEARDOWN_TIMEOUT_MS : HOOK_TIMEOUT_MS, HOOK_OUTPUT_BYTES, signal);
	if (result.exit === 0 && !result.error) return { exit: 0 };
	const output = (result.stderr.length ? result.stderr : result.stdout).toString().trim();
	const reason = result.error ?? `Exited with status ${result.exit}`;
	return { exit: result.exit, error: `${phase}: ${reason}${output ? `\n${output}${result.truncated ? "\n[output truncated]" : ""}` : ""}` };
}

const EDIT_GIT_OPTIONS = ["--no-optional-locks", "--no-replace-objects", "--no-lazy-fetch",
	"-c", "core.fsmonitor=false", "-c", "core.ignoreStat=false"];

function gitOutput(cwd: string, command: string, result: CommandResult): Buffer {
	if (result.exit !== 0 || result.error || result.truncated) {
		const reason = result.error ?? (result.truncated ? "output limit exceeded" : result.stderr.toString().trim().slice(0, 1000) || `exit ${result.exit}`);
		throw new Error(`git ${command} failed in ${cwd}: ${reason}`);
	}
	return result.stdout;
}

/** Read-only Git metadata commands that cannot invoke helpers. For worktree/index
 * mutations or worktree reads that can invoke filters, use the guarded runner. */
export async function runMetadataGit(
	cwd: string, options: string[], args: string[], env: NodeJS.ProcessEnv, outputLimit: number,
): Promise<Buffer> {
	const child = spawn("git", [...options, ...args], {
		cwd, env: { ...env, GIT_TERMINAL_PROMPT: "0" }, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
	});
	const result = await collectCommand(child, () => child.kill("SIGKILL"), GIT_TIMEOUT_MS, outputLimit);
	return gitOutput(cwd, args[0], result);
}

export async function editGit(cwd: string, ...args: string[]): Promise<string> {
	return (await runMetadataGit(cwd, EDIT_GIT_OPTIONS, args, isolatedEnv(), GIT_OUTPUT_BYTES)).toString();
}

/** Run Git under the edit's durable guard, retaining it if tree exit is unproven.
 * The command timeout starts after the guard is journaled and the supervisor spawns. */
export async function runGuardedGit(
	owner: GitProcessOwner, cwd: string, options: string[], args: string[], env: NodeJS.ProcessEnv, outputLimit: number,
): Promise<Buffer> {
	const child = await managedEditSpawn("git", [...options, ...args], {
		cwd, env: { ...env, GIT_TERMINAL_PROMPT: "0", PI_EDIT_RECORD_DIR: owner.recordDir, PI_EDIT_RUN_ID: owner.id },
	});
	const result = await collectCommand(child, () => cancelEditProcess(child), GIT_TIMEOUT_MS, outputLimit);
	return gitOutput(cwd, args[0], result);
}

const gitUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function decodeGitOutput(cwd: string, command: string, output: Buffer): string {
	try {
		return gitUtf8.decode(output);
	} catch (error) {
		throw new Error(`git ${command} returned non-UTF-8 output in ${cwd}`, { cause: error });
	}
}

export async function guardedEditGit(owner: GitProcessOwner, cwd: string, ...args: string[]): Promise<string> {
	const output = await runGuardedGit(owner, cwd, EDIT_GIT_OPTIONS, args, isolatedEnv(), GIT_OUTPUT_BYTES);
	return decodeGitOutput(cwd, args[0], output);
}

export function isMissing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export function ownerMayBeLive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// Permission failures and PID reuse are not evidence that an owner is dead.
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

export async function ensurePrivateDirectory(dir: string): Promise<void> {
	try {
		await mkdir(dir, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	if (!(await lstat(dir)).isDirectory() || path.relative(dir, await realpath(dir)) !== "") {
		throw new Error(`Not a private edit-state directory: ${dir}`);
	}
}

export async function writeRecord(file: string, record: object, createOnly = false): Promise<void> {
	const temporary = `${file}.${randomUUID()}.tmp`;
	const handle = await open(temporary, "wx", 0o600);
	try {
		try {
			await handle.writeFile(JSON.stringify(record), "utf8");
			await handle.sync();
		} finally {
			await handle.close();
		}
		if (createOnly) await link(temporary, file);
		else await rename(temporary, file);
		// Windows does not expose directory fsync through Node's file API.
		if (process.platform !== "win32") {
			const parent = await open(path.dirname(file), "r");
			try { await parent.sync(); } finally { await parent.close(); }
		}
	} finally {
		await unlink(temporary).catch((error) => { if (!isMissing(error)) throw error; });
	}
}

const RECOVERY_WAIT_MS = 30_000;
const CONTENDER = /^([0-9a-f]{16})-([1-9]\d{0,9})-[0-9a-f-]{36}$/;
const LOCAL_HOST = createHash("sha256").update(hostname()).digest("hex").slice(0, 16);

async function recoveryContenders(dir: string): Promise<{ name: string; pid: number; local: boolean }[]> {
	return (await readdir(dir)).map((name) => {
		const match = CONTENDER.exec(name);
		const pid = Number(match?.[2]);
		if (!match || pid > 0x7fffffff) throw new Error(`Invalid recovery contender: ${name}`);
		return { name, pid, local: match[1] === LOCAL_HOST };
	});
}

async function readTicket(contender: string): Promise<bigint | undefined> {
	try {
		if (!(await lstat(contender)).isDirectory()) throw new Error(`Invalid recovery directory: ${contender}`);
		const entries = await readdir(contender);
		if (entries.length === 0) return 0n;
		if (entries.length === 1 && /^[1-9]\d{0,39}$/.test(entries[0])) return BigInt(entries[0]);
		throw new Error(`Invalid recovery ticket: ${contender}`);
	} catch (error) {
		if (!isMissing(error)) throw error;
		return undefined;
	}
}

async function releaseTicket(contender: string, ticket?: bigint): Promise<void> {
	try {
		if (ticket) await rmdir(path.join(contender, String(ticket)));
		await rmdir(contender);
	} catch (error) {
		if (!isMissing(error)) throw error;
	}
}

/** A filesystem bakery lock. Each contender owns a unique path, so concurrent dead-owner
 * pruning cannot remove a replacement lock. PID alone would conflate calls in one process. */
export async function withRecoveryLock<T>(dir: string, signal: AbortSignal | undefined, recover: () => Promise<T>): Promise<T> {
	const name = `${LOCAL_HOST}-${process.pid}-${randomUUID()}`;
	const contender = path.join(dir, name);
	await mkdir(contender, { mode: 0o700 });
	let ticket: bigint | undefined;
	try {
		let max = 0n;
		for (const other of await recoveryContenders(dir)) {
			const observed = await readTicket(path.join(dir, other.name));
			if (observed && observed > max) max = observed;
		}
		const next = max + 1n;
		await mkdir(path.join(contender, String(next)));
		ticket = next;
		const started = performance.now();
		for (const other of await recoveryContenders(dir)) {
			if (other.name === name) continue;
			const otherDir = path.join(dir, other.name);
			while (true) {
				signal?.throwIfAborted();
				const observed = await readTicket(otherDir);
				if (observed === undefined) break;
				if (!other.local) throw new Error(`Recovery contender ${other.name} belongs to another host`);
				if (!ownerMayBeLive(other.pid)) {
					await releaseTicket(otherDir, observed);
					break;
				}
				if (observed > next || (observed === next && other.name > name)) break;
				if (performance.now() - started >= RECOVERY_WAIT_MS) throw new Error(`Timed out waiting for recovery owner ${other.name}`);
				await sleep(50, undefined, { signal });
			}
		}
		signal?.throwIfAborted();
		return await recover();
	} finally {
		await releaseTicket(contender, ticket);
	}
}
