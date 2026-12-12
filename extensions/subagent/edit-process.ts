import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, open, readdir, readFile, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const SUPERVISOR = fileURLToPath(new URL("./edit-process-supervisor.mjs", import.meta.url));
const GUARD_SUFFIX = /^[0-9a-f-]{36}\.guard$/;
const MAX_GUARD_BYTES = 4096;

function guardPrefix(id: string): string {
	if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error("Invalid edit process identity");
	return `${id}.process-`;
}

function missing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function validPid(pid: unknown): pid is number {
	return typeof pid === "number" && Number.isInteger(pid) && pid > 1 && pid <= 0x7fffffff;
}

function mayBeLive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// ESRCH is proof of absence; permissions and other errors are not.
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

async function journalIntent(file: string): Promise<void> {
	const handle = await open(file, "wx", 0o600);
	try {
		await handle.writeFile(`${JSON.stringify({ version: 1, host: hostname(), platform: process.platform })}\n`);
		await handle.sync();
	} finally {
		await handle.close();
	}
	if (process.platform !== "win32") {
		const parent = await open(path.dirname(file), "r");
		try { await parent.sync(); } finally { await parent.close(); }
	}
}

/** Start a shell-free foreground workload and return its supervisor's handle. The
 * supervisor forwards output and status (or reports supervision failure). stdin
 * is reserved for the controller lease; callers must not write to it or kill the
 * supervisor directly. Attach readers and completion handlers after awaiting. */
export async function managedEditSpawn(
	command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<ChildProcessWithoutNullStreams> {
	const { PI_EDIT_RECORD_DIR: recordDir, PI_EDIT_RUN_ID: id } = options.env;
	if (!recordDir || !path.isAbsolute(recordDir) || !id) {
		throw new Error("Managed edit launch requires an absolute PI_EDIT_RECORD_DIR and PI_EDIT_RUN_ID");
	}
	const file = path.join(recordDir, `${guardPrefix(id)}${randomUUID()}.guard`);
	const request = `${JSON.stringify({ command, args, env: options.env })}\n`;
	await journalIntent(file);

	// Do not run the workload's Node preloads in the supervisor. A standalone Bun/Pi
	// binary cannot execute the helper as a script; use Node from PATH in that case.
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "NODE_OPTIONS"));
	const runtime = process.versions.bun && !/^bun(?:\.exe)?$/i.test(path.basename(process.execPath)) ? "node" : process.execPath;
	let child: ChildProcessWithoutNullStreams;
	try {
		child = spawn(runtime, [SUPERVISOR, file], {
			cwd: options.cwd, env, shell: false, detached: true, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
		});
		child.stdin.on("error", () => child.stdin.destroy());
		await new Promise<void>((resolve, reject) => {
			child.once("spawn", resolve);
			child.on("error", reject);
		});
	} catch (error) {
		// No supervisor was spawned and no request was sent.
		await unlink(file).catch((cause) => { if (!missing(cause)) throw cause; });
		throw error;
	}
	// The supervisor cannot dispatch until here. Let the awaiting caller install
	// readers and exit/cancel listeners before even a very short command can run.
	setImmediate(() => {
		if (child.stdin.writable && !child.stdin.writableEnded) child.stdin.write(request);
	});
	return child;
}

/** Close the controller lease. The supervisor owns tree termination and escalation. */
export function cancelEditProcess(child: ChildProcessWithoutNullStreams): void {
	child.stdin.end();
}

/** Caller must exclude further launches for this edit while checking and cleaning up. */
export async function assertEditProcessesStopped(recordDir: string, id: string): Promise<void> {
	const prefix = guardPrefix(id);
	for (const name of await readdir(recordDir)) {
		if (!name.startsWith(prefix) || !GUARD_SUFFIX.test(name.slice(prefix.length))) continue;
		const file = path.join(recordDir, name);
		let contents: string;
		try {
			const stat = await lstat(file);
			if (!stat.isFile() || stat.size > MAX_GUARD_BYTES) throw new Error("Invalid process guard");
			contents = await readFile(file, "utf8");
		} catch (error) {
			if (missing(error)) continue;
			throw new Error(`Cannot check edit process guard ${file}: ${String(error)}`);
		}
		const outstanding = (reason: string) => new Error(
			`Edit processes outstanding: ${reason}. Guard: ${file}. Retry recovery after the foreground workload stops; ` +
			"if proof remains unavailable, verify that the supervisor and the entire workload tree are stopped before manually clearing this process guard.",
		);
		const [intentLine, activeLine, end, extra] = contents.split("\n");
		let intent, active;
		try {
			intent = JSON.parse(intentLine);
			if (activeLine) active = JSON.parse(activeLine);
		} catch {
			throw outstanding("invalid or incomplete launch journal");
		}
		if (intent?.version !== 1 || intent.host !== hostname() || intent.platform !== process.platform) {
			throw outstanding("launch journal is invalid or belongs to another host/platform");
		}
		if (activeLine === "" && end === undefined) throw outstanding("workload launch or exit is not yet confirmed");
		if (!validPid(active?.supervisor) || !validPid(active?.pid) || end !== "" || extra !== undefined) {
			throw outstanding("invalid or incomplete workload PID journal");
		}
		const { supervisor, pid } = active;
		if (mayBeLive(supervisor)) throw outstanding(`supervisor PID ${supervisor}, workload PID ${pid}`);
		if (process.platform === "win32") throw outstanding(`Windows workload tree for PID ${pid} has no confirmed exit`);
		if (mayBeLive(pid) || mayBeLive(-pid)) throw outstanding(`workload PID / process group ${pid} may still be live`);
		// The supervisor cannot launch again and the recorded POSIX group is gone.
		await unlink(file).catch((error) => { if (!missing(error)) throw error; });
	}
}
