import { spawn } from "node:child_process";
import { closeSync, fsyncSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { win32 } from "node:path";

const guard = process.argv[2];
const grouped = process.platform !== "win32";
const GRACE_MS = 1_000;
const STOP_DEADLINE_MS = 4_000;

let request = "";
let child;
let killer;
let taskkillDone = false;
let closed = false;
let exited = false;
let groupGone = false;
let stopping = false;
let forcedWindows = false;
let finished = false;
let failed = false;
let exitCode = 1;
let escalation;
let deadline;
let poll;

function report(error) {
	failed = true;
	if (process.stderr.writable) process.stderr.write(`Edit process supervisor: ${error}\n`);
}

function finish(provedStopped) {
	if (finished) return;
	finished = true;
	clearTimeout(escalation);
	clearTimeout(deadline);
	clearInterval(poll);
	if (provedStopped) {
		try { unlinkSync(guard); } catch (error) { if (error.code !== "ENOENT") report(error); }
	} else {
		report(`tree exit not confirmed; retained guard ${guard}`);
		child?.stdout.destroy();
		child?.stderr.destroy();
		child?.unref();
		if (killer && killer.exitCode === null && killer.signalCode === null) killer.kill();
	}
	process.exitCode = failed || stopping ? 1 : exitCode;
	process.stdin.destroy();
}

function waitBounded() {
	deadline ??= setTimeout(() => finish(false), STOP_DEADLINE_MS);
}

function signalGroup(signal) {
	if (groupGone) return;
	try {
		process.kill(-child.pid, signal);
	} catch (error) {
		if (error.code === "ESRCH") groupGone = true;
		else if (signal !== 0) report(error);
	}
}

function checkStopped() {
	if (!exited || finished) return;
	if (grouped) signalGroup(0);
	if (!closed || (grouped && !groupGone) || (killer && !taskkillDone)) return;
	finish(!forcedWindows);
}

function stop() {
	if (stopping || finished) return;
	stopping = true;
	if (!child) {
		finish(true); // No dispatch: the controller disappeared or cancelled before sending a request.
		return;
	}
	waitBounded();
	if (!child.pid) return; // Await spawn error/close.
	if (grouped) {
		signalGroup("SIGTERM");
		escalation = setTimeout(() => { signalGroup("SIGKILL"); checkStopped(); }, GRACE_MS);
		poll = setInterval(checkStopped, 50);
	} else if (!closed) {
		// taskkill walks a snapshot, not a kernel job object. Even success cannot
		// rule out descendants that raced enumeration or were already orphaned.
		forcedWindows = true;
		if (!exited) {
			try {
				killer = spawn(win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
					["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true, shell: false });
				killer.once("error", report);
				killer.once("close", (code) => {
					taskkillDone = true;
					if (code !== 0 && !finished) report(`taskkill exited with status ${code}`);
					checkStopped();
				});
				killer.unref();
			} catch (error) { report(error); }
		}
		// Never directly kill the root as a fallback: that can hide its descendants.
	}
	checkStopped();
}

function dispatch(line) {
	let command, args, env;
	try {
		({ command, args, env } = JSON.parse(line));
		child = spawn(command, args, {
			env, shell: false, detached: grouped, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
		});
	} catch (error) {
		report(error);
		finish(true); // Synchronous validation failure cannot have launched a child.
		return;
	}
	for (const [source, destination] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
		source.on("error", (error) => { report(error); stop(); });
		source.pipe(destination, { end: false });
	}
	child.on("error", (error) => {
		report(error);
		if (child.pid) stop();
	});
	child.once("exit", (code, signal) => {
		exited = true;
		exitCode = code ?? (128 + (constants.signals[signal] ?? 0));
		waitBounded(); // An inherited pipe must not hang completion forever.
		if (grouped && !stopping) {
			signalGroup(0);
			if (!groupGone) {
				report(`foreground descendants outlived workload PID ${child.pid}`);
				stop();
			}
		} else if (!grouped && signal) {
			forcedWindows = true;
		}
	});
	child.once("close", () => {
		closed = true;
		if (!child.pid) finish(true); // libuv confirmed the command never started.
		else checkStopped();
	});
	if (child.pid) {
		try {
			// Intent is already durable. An interrupted append remains outstanding;
			// only a complete PID receipt enables recovery to probe the POSIX group.
			const fd = openSync(guard, "a");
			try {
				writeFileSync(fd, `${JSON.stringify({ supervisor: process.pid, pid: child.pid })}\n`);
				fsyncSync(fd);
			} finally { closeSync(fd); }
		} catch (error) {
			report(error);
			stop();
		}
	}
}

// Dispatch only after installing the lease and signal/error monitoring. The
// workload never receives the lease handle, so controller death closes it.
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
process.stdout.on("error", stop);
process.stderr.on("error", stop);
process.stdin.on("end", stop);
process.stdin.on("close", stop);
process.stdin.on("error", stop);
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	if (finished || stopping || child) return;
	request += chunk;
	const newline = request.indexOf("\n");
	if (newline === -1) return;
	const line = request.slice(0, newline);
	request = "";
	dispatch(line);
});
