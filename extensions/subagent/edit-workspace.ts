import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { decodeGitOutput, type GitProcessOwner, runGuardedGit, runMetadataGit } from "./edit-runtime.ts";

export type EditTask = { agent: string; task: string; owns: string[]; forbidden: string[] };
type Recipe = { setup?: string[]; verify: string[]; teardown?: string[] };

const MAX_OUTPUT = 16 * 1024 * 1024;
const MAX_RECORDS = 100_000;
const MAX_CLAIMS = 1_024;
const MAX_RECIPE = 64 * 1024;
const RECIPE_PATH = ".pi/parallel-edits.json";
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const WORKSPACE_GIT_OPTIONS = [
	"--no-optional-locks", "--no-replace-objects", "--no-lazy-fetch",
	"-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
	"-c", "core.sparseCheckout=false", "-c", "index.sparse=false",
	"-c", "core.ignoreStat=false", "-c", "core.ignoreCase=false",
];

function gitEnvironment(): NodeJS.ProcessEnv {
	// Inherited Git variables can redirect even a command with an explicit cwd.
	return Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
}

// Only for read-only metadata commands that cannot invoke helpers. Disabling hooks
// and fsmonitor does not disable checkout or clean filters.
async function git(cwd: string, args: string[], maxBuffer = MAX_OUTPUT): Promise<string> {
	const output = await runMetadataGit(cwd, WORKSPACE_GIT_OPTIONS, args, gitEnvironment(), maxBuffer);
	return decodeGitOutput(cwd, args[0], output);
}

async function guardedGit(owner: GitProcessOwner, cwd: string, args: string[]): Promise<string> {
	return decodeGitOutput(cwd, args[0], await runGuardedGit(owner, cwd, WORKSPACE_GIT_OPTIONS, args, gitEnvironment(), MAX_OUTPUT));
}

function records(output: string): string[] {
	if (!output) return [];
	if (!output.endsWith("\0")) throw new Error("Incomplete Git record list");
	let count = 0;
	for (const char of output) {
		if (char === "\0" && ++count > MAX_RECORDS) throw new Error(`Git record limit exceeded (${MAX_RECORDS})`);
	}
	return output.slice(0, -1).split("\0");
}

function gitLine(output: string): string {
	if (!output.endsWith("\n") || output.slice(0, -1).includes("\n")) throw new Error("Expected one line from Git");
	return output.slice(0, -1);
}

function objectId(value: string): string {
	if (!SHA.test(value)) throw new Error(`Expected a full Git object ID, got ${JSON.stringify(value)}`);
	return value;
}

function aliasKey(path: string): string {
	return path.split("/").map((part) => part.normalize("NFKC").replace(/[ .]+$/, "").toUpperCase()).join("/");
}

function hasSafePathComponents(parts: string[]): boolean {
	// Reject ambiguous components, including Windows ADS, device names and 8.3 aliases.
	return parts.every((part) =>
		part && !/[\x00-\x1f\x7f\\:*?"<>|~]/.test(part) && !/[ .]$/.test(part) &&
		!/^\.git$/i.test(part) && !/^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9]|CONIN\$|CONOUT\$)(?: *\.|$)/i.test(part)
	);
}

function literalPath(value: unknown): string {
	// Declarations use a portable subset even when a claimed directory has other Git names beneath it.
	if (typeof value === "string" && value.length <= 1024 && /^[\x20-\x7e]+$/.test(value) && !/[\[\]]/.test(value)) {
		const parts = value.split("/");
		if (parts.length <= 64 && hasSafePathComponents(parts)) return value;
	}
	throw new Error(`Expected an unambiguous literal repo-relative path, got ${JSON.stringify(value)}`);
}

function covers(parent: string, child: string): boolean {
	return child === parent || child.startsWith(`${parent}/`);
}

function intersects(a: string, b: string): boolean {
	return covers(a, b) || covers(b, a);
}

function taskClaims(task: EditTask): { owns: string[]; forbidden: string[] } {
	if (!task || typeof task !== "object" || "cwd" in task ||
		typeof task.agent !== "string" || !task.agent.trim() || typeof task.task !== "string" || !task.task.trim() ||
		!Array.isArray(task.owns) || !task.owns.length || !Array.isArray(task.forbidden)) {
		throw new Error("Each edit requires an agent, task, nonempty owns and explicit forbidden paths");
	}
	if (task.owns.length + task.forbidden.length > MAX_CLAIMS) throw new Error(`Edit path limit exceeded (${MAX_CLAIMS})`);
	return { owns: Array.from(task.owns, literalPath), forbidden: Array.from(task.forbidden, literalPath) };
}

function validateClaims(owns: string[], forbidden: string[]): void {
	const excluded = forbidden.map(aliasKey);
	const ownerKeys = owns.map(aliasKey);
	for (const [index, key] of ownerKeys.entries()) {
		const collision = ownerKeys.findIndex((other, otherIndex) => otherIndex < index && intersects(key, other));
		if (collision !== -1) throw new Error(`Overlapping owned paths: ${owns[collision]} and ${owns[index]}`);
		const exclusion = excluded.findIndex((other) => intersects(key, other));
		if (exclusion !== -1) throw new Error(`Owned path ${owns[index]} intersects forbidden path ${forbidden[exclusion]}`);
	}
}

function checkTreePaths(output: string, owns: string[], forbidden: string[]): void {
	const ownerKeys = new Set(owns.map(aliasKey));
	const prefixes = new Map<string, { literal: string; needsDirectory: boolean }>();
	for (const claim of [...owns, ...forbidden]) {
		let prefix = "";
		for (const part of claim.split("/")) {
			prefix = prefix ? `${prefix}/${part}` : part;
			const key = aliasKey(prefix);
			const previous = prefixes.get(key);
			if (previous && previous.literal !== prefix) throw new Error(`Aliased claim prefixes: ${previous.literal} and ${prefix}`);
			prefixes.set(key, { literal: prefix, needsDirectory: prefix !== claim || !!previous?.needsDirectory });
		}
	}
	const treePaths = new Map<string, string>();
	for (const entry of records(output)) {
		const tab = entry.indexOf("\t");
		if (tab < 0) throw new Error("Invalid Git tree record");
		const mode = entry.slice(0, 6);
		const path = entry.slice(tab + 1);
		const key = aliasKey(path);
		const previous = treePaths.get(key);
		if (previous !== undefined) throw new Error(`Aliased paths in Git tree: ${previous} and ${path}`);
		treePaths.set(key, path);
		const match = prefixes.get(key);
		const link = mode === "120000" || mode === "160000";
		if (match) {
			if (path !== match.literal) throw new Error(`Claim ${match.literal} aliases Git tree path ${path}`);
			if (link || (match.needsDirectory && mode !== "040000")) {
				throw new Error(`Claim crosses a symlink, submodule or non-directory Git tree path: ${path}`);
			}
		}
		if (link) {
			// A claim on a parent directory also owns the Git entries beneath it.
			for (let end = key.lastIndexOf("/"); end > 0; end = key.lastIndexOf("/", end - 1)) {
				if (ownerKeys.has(key.slice(0, end))) throw new Error(`Owned path contains a symlink or submodule: ${path}`);
			}
		}
	}
}

function parseRecipe(source: string): Recipe {
	const value: unknown = JSON.parse(source);
	if (!value || typeof value !== "object" || Array.isArray(value) ||
		Object.keys(value).some((key) => !["verify", "setup", "teardown"].includes(key))) {
		throw new Error("Expected a recipe object with verify and optional paired setup and teardown");
	}
	const config = value as Record<string, unknown>;
	function argv(key: string): string[] {
		const args = config[key];
		if (!Array.isArray(args) || !args.length || typeof args[0] !== "string" || !args[0].trim() ||
			args.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
			throw new Error(`Expected a nonempty ${key} argv with a command and string arguments`);
		}
		return args;
	}
	const verify = argv("verify");
	if (!("setup" in config) && !("teardown" in config)) return { verify };
	return { verify, setup: argv("setup"), teardown: argv("teardown") };
}

/** Read and validate the regular recipe blob from a full commit ID, never the checkout or index. */
export async function readCommittedRecipe(root: string, base: string): Promise<Recipe> {
	try {
		if (gitLine(await git(root, ["rev-parse", "--verify", `${objectId(base)}^{commit}`])) !== base) {
			throw new Error("Base is not a commit");
		}
		const manifest = records(await git(root, ["ls-tree", "-z", "--full-tree", base, "--", RECIPE_PATH], MAX_RECIPE));
		const match = /^100(?:644|755) blob ([0-9a-f]+)\t\.pi\/parallel-edits\.json$/.exec(manifest[0] ?? "");
		if (!match || manifest.length !== 1) throw new Error("Missing regular recipe file");
		return parseRecipe(await git(root, ["cat-file", "blob", objectId(match[1])], MAX_RECIPE));
	} catch (error) {
		throw new Error(`Invalid ${RECIPE_PATH} at ${base}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
	}
}

async function repository(cwd: string): Promise<{ root: string; commonDir: string }> {
	const root = await realpath(gitLine(await git(cwd, ["rev-parse", "--show-toplevel"])));
	const commonDir = await realpath(gitLine(await git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"])));
	return { root, commonDir };
}

/** Pin one base and read its recipe; the caller's index and dirty files are not inputs. */
export async function preflight(cwd: string, tasks: EditTask[]): Promise<{ root: string; commonDir: string; base: string; recipe: Recipe }> {
	if (!Array.isArray(tasks) || !tasks.length || tasks.length > MAX_CLAIMS) throw new Error("Expected a bounded, nonempty edit batch");
	const owns: string[] = [];
	const forbidden: string[] = [];
	for (const task of tasks) {
		const claims = taskClaims(task);
		owns.push(...claims.owns);
		forbidden.push(...claims.forbidden);
		if (owns.length + forbidden.length > MAX_CLAIMS) throw new Error(`Batch path limit exceeded (${MAX_CLAIMS})`);
	}
	validateClaims(owns, forbidden);

	const { root, commonDir } = await repository(cwd);
	const base = objectId(gitLine(await git(root, ["rev-parse", "--verify", "HEAD^{commit}"])));
	checkTreePaths(await git(root, ["ls-tree", "-rtz", "--full-tree", base]), owns, forbidden);
	return { root, commonDir, base, recipe: await readCommittedRecipe(root, base) };
}

function filesystemKey(path: string): string {
	return process.platform === "win32" || process.platform === "darwin" ? path.toUpperCase() : path;
}

function sameLocation(a: string, b: string): boolean {
	return filesystemKey(a) === filesystemKey(b);
}

function containsLocation(parent: string, child: string): boolean {
	const rel = relative(filesystemKey(parent), filesystemKey(child));
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function exists(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

async function registeredWorktrees(root: string): Promise<string[]> {
	return records(await git(root, ["worktree", "list", "--porcelain", "-z"]))
		.filter((record) => record.startsWith("worktree "))
		.map((record) => {
			const path = record.slice("worktree ".length);
			if (!isAbsolute(path)) throw new Error(`Invalid registered worktree path: ${path}`);
			return resolve(path);
		});
}

/** Build an admission check for canonical prompt paths, independent of later setup. */
export async function editPromptPathPolicy(cwd: string): Promise<(target: string) => boolean> {
	const { root, commonDir } = await repository(cwd);
	if (!sameLocation(root, await realpath(cwd))) {
		throw new Error("Start Pi at the trusted Git repository root to run parallel edits.");
	}
	const excluded = new Set([root, commonDir]);
	for (const worktree of await registeredWorktrees(root)) {
		try {
			excluded.add(await realpath(worktree));
		} catch (error) {
			// Stale worktree entries have no files to exclude.
			if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
		}
	}
	return (target) => ![...excluded].some((dir) => containsLocation(dir, target));
}

async function branchRef(dir: string, branch: string): Promise<string> {
	if (typeof branch !== "string" || !branch || branch.startsWith("-") || /[\x00-\x20\x7f~^:?*\[\\]/.test(branch)) {
		throw new Error(`Expected a Git branch name, got ${JSON.stringify(branch)}`);
	}
	const ref = `refs/heads/${branch}`;
	await git(dir, ["check-ref-format", ref]);
	return ref;
}

/** Create a new branch and linked worktree. The destination's parent must exist. */
export async function addWorkspace(root: string, base: string, branch: string, dir: string, owner: GitProcessOwner): Promise<void> {
	const repo = await repository(root);
	await branchRef(repo.root, branch);
	if (gitLine(await git(repo.root, ["cat-file", "-t", objectId(base)])) !== "commit") throw new Error("Base is not a commit");
	if (!isAbsolute(dir)) throw new Error("Workspace destination must be absolute");
	const parent = await realpath(dirname(resolve(dir)));
	const target = join(parent, literalPath(basename(resolve(dir))));
	if (!sameLocation(target, resolve(dir))) throw new Error(`Workspace destination passes through an alias: ${dir}`);
	if (await exists(target)) throw new Error(`Workspace destination already exists: ${target}`);
	for (const path of await registeredWorktrees(repo.root)) {
		let worktree = path;
		if (await exists(path)) worktree = await realpath(path);
		if (containsLocation(target, worktree) ||
			(containsLocation(worktree, target) && !containsLocation(repo.commonDir, target))) {
			throw new Error(`Workspace destination overlaps registered worktree: ${worktree}`);
		}
	}
	await guardedGit(owner, repo.root, ["worktree", "add", "--no-track", "-b", branch, "--", target, base]);
}

async function linkedWorkspace(dir: string): Promise<{ root: string; commonDir: string; gitDir: string }> {
	const root = await realpath(dir);
	if (!isAbsolute(dir) || !sameLocation(resolve(dir), root) || !(await lstat(dir)).isDirectory()) {
		throw new Error(`Expected an absolute, unaliased worktree path: ${dir}`);
	}
	const repo = await repository(root);
	if (!sameLocation(root, repo.root) || !(await lstat(join(root, ".git"))).isFile()) {
		throw new Error(`Expected the root of a linked Git worktree: ${dir}`);
	}
	const gitDir = await realpath(gitLine(await git(root, ["rev-parse", "--absolute-git-dir"])));
	if (!sameLocation(dirname(gitDir), join(repo.commonDir, "worktrees")) ||
		!(await registeredWorktrees(root)).some((entry) => sameLocation(entry, root))) {
		throw new Error(`Workspace is not registered at ${root}`);
	}
	return { ...repo, gitDir };
}

async function checkOperation(gitDir: string, commonDir: string): Promise<void> {
	for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_START", "index.lock"]) {
		if (await exists(join(gitDir, marker))) throw new Error(`Workspace has an in-progress Git operation: ${marker}`);
	}
	if (await exists(join(commonDir, "info", "grafts"))) throw new Error("Git grafts obscure workspace history");
}

async function indexGitlinks(root: string): Promise<Set<string>> {
	const gitlinks = new Set<string>();
	for (const entry of records(await git(root, ["ls-files", "--stage", "-v", "-z"]))) {
		const match = /^H (\d{6}) [0-9a-f]+ (\d)\t/.exec(entry);
		if (!match || match[2] !== "0") {
			throw new Error(`Workspace index has unmerged, skip-worktree or assume-unchanged entries: ${JSON.stringify(entry.slice(0, 200))}`);
		}
		if (match[1] === "160000") gitlinks.add(entry.slice(match[0].length));
	}
	return gitlinks;
}

async function statusPaths(root: string, owner: GitProcessOwner): Promise<string[]> {
	const output = await guardedGit(owner, root, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=none"]);
	return records(output).map((entry) => {
		if (entry.length < 4 || entry[2] !== " ") throw new Error("Invalid Git status record");
		return entry.slice(3);
	});
}

function scopeCheck(path: string, owns: string[], forbidden: string[]): void {
	// Audit NUL-delimited Git names as data, not declarations or pathspecs.
	if (!hasSafePathComponents(path.split("/"))) {
		throw new Error(`Expected an unambiguous Git repo-relative path, got ${JSON.stringify(path)}`);
	}
	if (!owns.some((owner) => covers(owner, path)) || forbidden.some((exclude) => intersects(aliasKey(exclude), aliasKey(path)))) {
		throw new Error(`Out-of-scope workspace change: ${path}`);
	}
}

async function inspectWorkspace(dir: string, base: string, branch: string, task: EditTask, owner: GitProcessOwner) {
	const { owns, forbidden } = taskClaims(task);
	validateClaims(owns, forbidden);
	const scope = (path: string) => scopeCheck(path, owns, forbidden);
	const { root, commonDir, gitDir } = await linkedWorkspace(dir);
	await checkOperation(gitDir, commonDir);
	const ref = await branchRef(root, branch);
	if (gitLine(await git(root, ["symbolic-ref", "--no-recurse", "HEAD"])) !== ref) throw new Error(`Expected workspace on ${ref}`);
	const head = objectId(gitLine(await git(root, ["rev-parse", "--verify", ref])));
	await git(root, ["merge-base", "--is-ancestor", objectId(base), head]);
	checkTreePaths(await git(root, ["ls-tree", "-rtz", "--full-tree", base]), owns, forbidden);
	if (head !== base) checkTreePaths(await git(root, ["ls-tree", "-rtz", "--full-tree", head]), owns, forbidden);
	const range = `${base}..${head}`;
	if (await git(root, ["rev-list", "--max-count=1", "--min-parents=2", range])) throw new Error("Workspace history contains a merge");

	// Inspect every commit, not only the net diff, and turn renames into two scoped paths.
	for (const path of records(await git(root, ["log", "--format=", "--no-show-signature", "--name-only", "-z", "--no-renames",
		"--no-ext-diff", "--no-textconv", "--ignore-submodules=none", range]))) scope(path);
	const gitlinks = await indexGitlinks(root);
	for (const path of await statusPaths(root, owner)) {
		scope(path);
		if (gitlinks.has(path)) throw new Error(`Workspace changes submodule ${path}`);
	}
	return { root, ref, head, scope, owns, forbidden };
}

/** Audit the branch history, index and Git-visible working changes without staging. */
export async function auditWorkspace(dir: string, base: string, branch: string, task: EditTask, owner: GitProcessOwner): Promise<void> {
	await inspectWorkspace(dir, base, branch, task, owner);
}

/** Commit an audited tree without hooks or implicit merges; return the clean branch tip. */
export async function snapshotWorkspace(dir: string, base: string, branch: string, task: EditTask, owner: GitProcessOwner): Promise<string> {
	const { root, ref, head, scope, owns, forbidden } = await inspectWorkspace(dir, base, branch, task, owner);
	await guardedGit(owner, root, ["add", "--all", "--", "."]);
	const gitlinks = await indexGitlinks(root);
	const tree = objectId(gitLine(await guardedGit(owner, root, ["write-tree"])));
	const changed = records(await git(root, ["diff-tree", "-r", "--no-commit-id", "--name-only", "-z", "--no-renames",
		"--no-ext-diff", "--no-textconv", "--ignore-submodules=none", head, tree]));
	for (const path of changed) {
		scope(path);
		if (gitlinks.has(path)) throw new Error(`Workspace changes submodule ${path}`);
	}
	let snapshot = head;
	if (changed.length) {
		checkTreePaths(await git(root, ["ls-tree", "-rtz", "--full-tree", tree]), owns, forbidden);
		snapshot = objectId(gitLine(await guardedGit(owner, root, ["-c", "user.name=Pi Parallel Edits", "-c", "user.email=parallel-edits@pi.invalid",
			"commit-tree", tree, "--no-gpg-sign", "-p", head, "-m", "Snapshot parallel edit"])));
		// Compare-and-swap keeps a concurrently advanced branch intact.
		await guardedGit(owner, root, ["update-ref", "--no-deref", "-m", "snapshot parallel edit", ref, snapshot, head]);
	}
	const result = await inspectWorkspace(dir, base, branch, task, owner);
	if (result.head !== snapshot || (await statusPaths(root, owner)).length) throw new Error(`Workspace is not clean at snapshot ${snapshot}`);
	return snapshot;
}

/** Retire a successful worktree only if Git-clean. Ignored build output may be discarded. */
export async function removeCleanWorkspace(root: string, dir: string, owner: GitProcessOwner): Promise<void> {
	const repo = await repository(root);
	const workspace = await linkedWorkspace(dir);
	if (sameLocation(repo.root, workspace.root) || !sameLocation(repo.commonDir, workspace.commonDir)) {
		throw new Error(`Not a separate linked worktree of ${repo.root}: ${dir}`);
	}
	await checkOperation(workspace.gitDir, workspace.commonDir);
	await indexGitlinks(workspace.root);
	if ((await statusPaths(workspace.root, owner)).length) throw new Error(`Workspace has changes to retain: ${workspace.root}`);
	// Git's non-forced removal independently refuses dirty or locked worktrees.
	await guardedGit(owner, repo.root, ["worktree", "remove", "--", workspace.root]);
}
