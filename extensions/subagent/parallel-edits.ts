import { randomUUID } from "node:crypto";
import { lstat, readdir, readFile, realpath, rm, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import * as path from "node:path";
import { assertEditProcessesStopped } from "./edit-process.ts";
import {
	addWorkspace, auditWorkspace, type EditTask, preflight, readCommittedRecipe, removeCleanWorkspace,
	snapshotWorkspace,
} from "./edit-workspace.ts";
import {
	editEnvironment, editGit, ensurePrivateDirectory, errorText, type GitProcessOwner, guardedEditGit,
	isMissing, ownerMayBeLive, runEditHook, withRecoveryLock, writeRecord,
} from "./edit-runtime.ts";

const MAX_TASKS = 8;
const MAX_CONCURRENCY = 4;
const ID = /^edit_[0-9a-f]{32}$/;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const RECORD_BYTES = 128 * 1024;

export interface EditResult {
	agent: string;
	task: string;
	ok: boolean;
	branch?: string;
	worktree?: string;
	commit?: string;
	verifyExit: number | null;
	workerExit: number | null;
	/** Runtime cleanup, independent of whether the edit checkout was removed. */
	cleanup: "not-needed" | "clean" | "outstanding";
	cleanupError?: string;
	/** Why the non-forced removal did not retire the clean, verified checkout. */
	retentionWarning?: string;
	error?: string;
}

type Worker = (
	task: EditTask, dir: string, env: NodeJS.ProcessEnv, signal: AbortSignal | undefined,
) => Promise<{ exitCode: number; error?: string }>;

type Admission = Awaited<ReturnType<typeof preflight>>;

interface Repository {
	root: string;
	commonDir: string;
	records: string;
	worktrees: string;
	teardowns: string;
	recovery: string;
}

interface TaskRecord {
	version: 1;
	id: string;
	commonDir: string;
	base: string;
	host: string;
	owner: number | null;
	setupAttempted: boolean;
	teardownCompleted?: true;
	teardown?: string[];
}

function newResult(task: EditTask): EditResult {
	return { agent: task.agent, task: task.task, ok: false, verifyExit: null, workerExit: null, cleanup: "not-needed" };
}

function assertRunning(signal?: AbortSignal): void {
	if (signal?.aborted) throw new Error("Edit cancelled");
}

async function openRepository(admission: Admission): Promise<Repository> {
	const [root, commonDir] = await Promise.all([realpath(admission.root), realpath(admission.commonDir)]);
	const state = path.join(commonDir, "pi-parallel-edits");
	const records = path.join(state, "records");
	const worktrees = path.join(state, "worktrees");
	const teardowns = path.join(state, "teardowns");
	const recovery = path.join(state, "recovery");
	await ensurePrivateDirectory(state);
	await Promise.all([records, worktrees, teardowns, recovery].map(ensurePrivateDirectory));
	return { root, commonDir, records, worktrees, teardowns, recovery };
}

function workspace(repo: Repository, id: string) {
	return { dir: path.join(repo.worktrees, id), branch: `pi-edit/${id}` };
}

function hookEnvironment(repo: Repository, worktree: string): NodeJS.ProcessEnv {
	return { PI_EDIT_RECORD_DIR: repo.records, PI_EDIT_WORKTREE: worktree };
}

async function isRegisteredWorkspace(repo: Repository, dir: string): Promise<boolean> {
	const registered = await editGit(repo.root, "worktree", "list", "--porcelain", "-z");
	return registered.split("\0").some((entry) => entry.startsWith("worktree ") && samePath(dir, entry.slice(9)));
}

async function assertWorkspace(repo: Repository, dir: string): Promise<void> {
	if (!(await lstat(dir)).isDirectory() || path.relative(dir, await realpath(dir)) !== ""
		|| !(await lstat(path.join(dir, ".git"))).isFile()) {
		throw new Error(`Worktree is not the original linked directory: ${dir}`);
	}
	if (!(await isRegisteredWorkspace(repo, dir))) {
		throw new Error(`Worktree is not registered in this repository: ${dir}`);
	}
	const location = await editGit(dir, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--absolute-git-dir");
	const [top, common, gitDir, end, extra] = location.split(/\r?\n/);
	const expectedGitDir = path.join(repo.commonDir, "worktrees", path.basename(dir));
	if (!top || !common || !gitDir || end !== "" || extra !== undefined
		|| !samePath(dir, top) || !samePath(repo.commonDir, common) || !samePath(expectedGitDir, gitDir)) {
		throw new Error(`Worktree points to a different checkout or repository: ${dir}`);
	}
}

function samePath(expected: string, actual: string): boolean {
	return path.isAbsolute(actual) && path.relative(expected, actual) === "";
}

async function assertSnapshot(repo: Repository, dir: string, branch: string, sha: string, owner: GitProcessOwner): Promise<void> {
	await assertWorkspace(repo, dir);
	const ref = await editGit(dir, "symbolic-ref", "--no-recurse", "HEAD");
	const head = await editGit(dir, "rev-parse", "--verify", "HEAD");
	const changes = await guardedEditGit(owner, dir, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none");
	if (ref.trimEnd() !== `refs/heads/${branch}` || head.trimEnd() !== sha || changes !== "") {
		throw new Error("Expected the original branch, snapshot HEAD and a clean Git worktree; changes were retained");
	}
}

function isArgv(value: unknown): value is string[] {
	return Array.isArray(value) && value.length > 0 && typeof value[0] === "string" && value[0].trim() !== ""
		&& value.every((word) => typeof word === "string" && !word.includes("\0"));
}

async function readRecord(repo: Repository, file: string, id: string): Promise<TaskRecord | undefined> {
	try {
		const stat = await lstat(file);
		if (!stat.isFile() || stat.size > RECORD_BYTES) throw new Error("Record is not a bounded regular file");
		const record = JSON.parse(await readFile(file, "utf8"));
		if (record?.version !== 1 || record.id !== id || record.commonDir !== repo.commonDir
			|| typeof record.base !== "string" || !OID.test(record.base) || typeof record.host !== "string" || !record.host
			|| (record.owner !== null && (!Number.isInteger(record.owner) || record.owner < 1 || record.owner > 0x7fffffff))
			|| typeof record.setupAttempted !== "boolean"
			|| (record.teardownCompleted !== undefined && (record.teardownCompleted !== true || !record.setupAttempted))
			|| (record.teardown !== undefined && !isArgv(record.teardown)) || (record.setupAttempted && !record.teardown)) {
			throw new Error("Record has invalid ownership or runtime data");
		}
		return record;
	} catch (error) {
		if (!isMissing(error)) throw error;
		return undefined;
	}
}

async function trustedTeardown(repo: Repository, record: TaskRecord): Promise<string[]> {
	const { teardown } = await readCommittedRecipe(repo.root, record.base);
	if (!teardown || JSON.stringify(teardown) !== JSON.stringify(record.teardown)) {
		throw new Error("Recorded teardown no longer matches the trusted base recipe");
	}
	return teardown;
}

async function disposeTeardownWorkspace(repo: Repository, dir: string, owner: GitProcessOwner): Promise<void> {
	// Only the recorded run's separate controller checkout is disposable, never the edit checkout.
	const stat = await lstat(dir).catch((error) => { if (!isMissing(error)) throw error; });
	if (stat && (!stat.isDirectory() || !samePath(dir, await realpath(dir)))) {
		throw new Error(`Teardown workspace is not the original private directory: ${dir}`);
	}
	const admin = path.join(repo.commonDir, "worktrees", path.basename(dir));
	const gitfile = path.join(dir, ".git");
	if (stat) {
		const pointer = await lstat(gitfile).catch((error) => { if (!isMissing(error)) throw error; });
		if (pointer) {
			const target = pointer.isFile() && /^gitdir: (.+)\r?\n$/.exec(await readFile(gitfile, "utf8"))?.[1];
			if (!target || !samePath(admin, path.resolve(dir, target))) {
				throw new Error(`Refusing to dispose of a different checkout at ${dir}`);
			}
		}
	}
	if (await isRegisteredWorkspace(repo, dir)) {
		const backlink = (await readFile(path.join(admin, "gitdir"), "utf8")).replace(/\r?\n$/, "");
		if (!samePath(gitfile, path.resolve(admin, backlink))) throw new Error(`Unexpected teardown checkout registration: ${dir}`);
		// An interrupted add can leave Git's initialization lock in place.
		await guardedEditGit(owner, repo.root, "worktree", "remove", "--force", "--force", "--", dir);
	} else if (stat) {
		// Git may have left a directory without a registration after an interrupted add or remove.
		await rm(dir, { recursive: true, force: true });
	}
}

async function cleanupRuntime(repo: Repository, record: TaskRecord, file: string): Promise<void> {
	const { id } = record;
	const owner = { recordDir: repo.records, id };
	await assertEditProcessesStopped(repo.records, id);
	if (!record.setupAttempted) return;

	await ensurePrivateDirectory(repo.teardowns);
	// The durable task record reserves this private path before setup or any checkout creation.
	const dir = path.join(repo.teardowns, `teardown-${id}`);
	await disposeTeardownWorkspace(repo, dir, owner);
	if (record.teardownCompleted) return;

	const teardown = await trustedTeardown(repo, record);
	let failure: string | undefined;
	try {
		await guardedEditGit(owner, repo.root, "-c", "core.hooksPath=/dev/null", "-c", "core.sparseCheckout=false", "-c", "index.sparse=false",
			"worktree", "add", "--detach", "--", dir, record.base);
		await assertWorkspace(repo, dir);
		const head = await editGit(dir, "rev-parse", "--verify", "HEAD");
		const changes = await guardedEditGit(owner, dir, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none");
		if (head.trimEnd() !== record.base || changes !== "") throw new Error("Teardown workspace is not clean at the recorded base");
		const outcome = await runEditHook("teardown", teardown, dir, id, undefined, hookEnvironment(repo, workspace(repo, id).dir));
		if (outcome.error) throw new Error(outcome.error);
		// A retry need only dispose of the checkout once successful teardown is durable.
		record.teardownCompleted = true;
		await writeRecord(file, record);
	} catch (error) {
		failure = errorText(error);
	}
	try {
		await assertEditProcessesStopped(repo.records, id);
		await disposeTeardownWorkspace(repo, dir, owner);
	} catch (error) {
		if (failure !== undefined) throw new Error(`${failure}\nTeardown workspace ${dir}: ${errorText(error)}`);
		throw error;
	}
	if (failure !== undefined) throw new Error(failure);
}

async function recoverAbandoned(repo: Repository, signal?: AbortSignal): Promise<string[]> {
	return withRecoveryLock(repo.recovery, signal, async () => {
		const failures: string[] = [];
		for (const name of await readdir(repo.records)) {
			assertRunning(signal);
			if (!name.endsWith(".json")) continue;
			const id = name.slice(0, -5);
			const file = path.join(repo.records, name);
			try {
				if (!ID.test(id)) throw new Error("Invalid edit identity");
				const record = await readRecord(repo, file, id);
				if (!record) continue;
				if (record.host !== hostname()) throw new Error(`Owner host ${record.host} cannot be checked here`);
				if (record.owner !== null && ownerMayBeLive(record.owner)) continue;
				await cleanupRuntime(repo, record, file);
				// An abandoned checkout was not handed off; leave its files and branch alone.
				await unlink(file);
			} catch (error) {
				failures.push(`${file}: ${errorText(error)}`);
			}
		}
		return failures;
	});
}

async function runEdit(
	repo: Repository, admission: Admission, task: EditTask, signal: AbortSignal | undefined, worker: Worker,
): Promise<EditResult> {
	const result = newResult(task);
	const id = `edit_${randomUUID().replaceAll("-", "")}`;
	const owner = { recordDir: repo.records, id };
	const { dir, branch } = workspace(repo, id);
	const file = path.join(repo.records, `${id}.json`);
	const record: TaskRecord = {
		version: 1, id, commonDir: repo.commonDir, base: admission.base, host: hostname(),
		owner: process.pid, setupAttempted: false, teardown: admission.recipe.teardown,
	};
	let recorded = false;
	const hookEnv = hookEnvironment(repo, dir);
	// Batch cancellation is checked at phase boundaries for Git. Its own timeout
	// uses the durable process guard; cleanup does not inherit the batch signal.
	try {
		assertRunning(signal);
		await writeRecord(file, record, true);
		recorded = true;
		assertRunning(signal);
		// Report the path even if Git fails after partially acquiring the worktree.
		result.branch = branch;
		result.worktree = dir;
		await addWorkspace(repo.root, admission.base, branch, dir, owner);
		await assertWorkspace(repo, dir);
		assertRunning(signal);
		if (admission.recipe.setup) {
			await writeRecord(file, { ...record, setupAttempted: true });
			record.setupAttempted = true;
			const setup = await runEditHook("setup", admission.recipe.setup, dir, id, signal, hookEnv);
			if (setup.error) throw new Error(setup.error);
		}
		assertRunning(signal);
		const outcome = await worker(copyTask(task), dir, { ...editEnvironment(id), ...hookEnv }, signal);
		result.workerExit = outcome.exitCode;
		if (outcome.exitCode !== 0 || outcome.error) throw new Error(outcome.error || `Worker exited with status ${outcome.exitCode}`);
		assertRunning(signal);
		await assertWorkspace(repo, dir);
		const sha = await snapshotWorkspace(dir, admission.base, branch, task, owner);
		await assertSnapshot(repo, dir, branch, sha, owner);
		assertRunning(signal);
		const verify = await runEditHook("verify", admission.recipe.verify, dir, id, signal, hookEnv);
		result.verifyExit = verify.exit;
		if (verify.error) throw new Error(verify.error);
		await auditWorkspace(dir, admission.base, branch, task, owner);
		await assertSnapshot(repo, dir, branch, sha, owner);
		assertRunning(signal);
		result.commit = sha;
	} catch (error) {
		result.error = errorText(error);
	}

	if (!recorded) return result;
	try {
		await cleanupRuntime(repo, record, file);
		let retentionWarning: string | undefined;
		if (result.commit && !result.error) {
			if (!signal?.aborted) {
				try {
					await assertSnapshot(repo, dir, branch, result.commit, owner);
				} catch (error) {
					result.error = `Could not hand off ${branch}: ${errorText(error)}`;
				}
				await assertEditProcessesStopped(repo.records, id);
			}
			// Removal is the handoff cutoff: an abort after it starts cannot retain the checkout.
			if (signal?.aborted) result.error ??= "Edit cancelled";
			if (!result.error) {
				try {
					await removeCleanWorkspace(repo.root, dir, owner);
					delete result.worktree;
				} catch (error) {
					await assertEditProcessesStopped(repo.records, id);
					// Git can refuse a clean checkout (e.g. a populated submodule). Do not
					// downgrade drift or a partial removal to a retention warning.
					try {
						await auditWorkspace(dir, admission.base, branch, task, owner);
						await assertSnapshot(repo, dir, branch, result.commit, owner);
						retentionWarning = errorText(error);
					} catch (snapshotError) {
						result.error = `Could not hand off ${branch}: ${errorText(snapshotError)}`;
					}
				}
			}
		}
		await assertEditProcessesStopped(repo.records, id);
		await unlink(file);
		result.cleanup = "clean";
		result.ok = Boolean(result.commit && !result.error);
		if (retentionWarning) result.retentionWarning = retentionWarning;
	} catch (error) {
		result.ok = false;
		result.cleanup = "outstanding";
		result.cleanupError = errorText(error);
		try {
			await writeRecord(file, { ...record, owner: null });
		} catch (releaseError) {
			result.cleanupError += `\nRecovery record ${file}: ${errorText(releaseError)}`;
		}
	}
	return result;
}

function copyTask(task: EditTask): EditTask {
	return { ...task, owns: [...task.owns], forbidden: [...task.forbidden] };
}

/** Preflight rejects invalid batches before acquisition. Recovery and execution return input-ordered
 * statuses. A worker must not resolve until its checkout mutations and child processes are done. */
export async function runParallelEdits(
	cwd: string, tasks: EditTask[], signal: AbortSignal | undefined, worker: Worker,
): Promise<EditResult[]> {
	if (!Array.isArray(tasks) || tasks.length < 1 || tasks.length > MAX_TASKS) throw new Error(`Expected 1–${MAX_TASKS} edit tasks`);
	const batch = tasks.map(copyTask);
	const admission = await preflight(cwd, batch);
	if (signal?.aborted) return batch.map((task) => ({ ...newResult(task), error: "Edit cancelled" }));
	let repo: Repository;
	let failures: string[];
	try {
		repo = await openRepository(admission);
		failures = await recoverAbandoned(repo, signal);
	} catch (error) {
		failures = [errorText(error)];
		return blockedByRecovery(batch, failures);
	}
	if (failures.length) return blockedByRecovery(batch, failures);

	const results: EditResult[] = new Array(batch.length);
	let next = 0;
	await Promise.all(Array.from({ length: Math.min(batch.length, MAX_CONCURRENCY) }, async () => {
		while (next < batch.length) {
			const index = next++;
			results[index] = await runEdit(repo, admission, batch[index], signal, worker);
		}
	}));
	await Promise.all(results.map(async (result) => {
		if (!result.ok) return;
		try {
			const head = await editGit(repo.root, "show-ref", "--verify", "--hash", `refs/heads/${result.branch}`);
			if (head.trimEnd() !== result.commit) throw new Error(`now points to ${head.trimEnd()}`);
		} catch (error) {
			result.ok = false;
			result.error = `Could not hand off ${result.branch} at verified commit ${result.commit}: ${errorText(error)}`;
		}
	}));
	return results;
}

function blockedByRecovery(tasks: EditTask[], failures: string[]): EditResult[] {
	return tasks.map((task) => ({
		...newResult(task), error: "Edit not started: recovery could not complete",
		cleanup: "outstanding", cleanupError: failures.join("\n"),
	}));
}
