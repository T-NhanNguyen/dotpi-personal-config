import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pathToFileURL } from "node:url";

const sdkEntry = process.argv[2];
if (!sdkEntry) throw new Error("Pass the installed Pi SDK's dist/index.js path.");
const repo = new URL("../../../", import.meta.url);
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "pi-profile-test-")));
const agentDir = join(tmp, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;
const opened = [];

try {
	const { createAgentSession, SettingsManager, SessionManager } = await import(pathToFileURL(resolve(sdkEntry)).href);
	const pkg = join(tmp, "config-package");
	const cwd = join(tmp, "project");
	const projectPi = join(cwd, ".pi");
	const path = join(projectPi, "settings.json");
	const extra = join(tmp, "extra-package");
	const profilePath = (name) => join(pkg, "profiles", name);
	const writeJson = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2));
	const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
	const keep = { source: relative(projectPi, extra), extensions: [] };
	const initial = { packages: [keep], quietStartup: true };
	mkdirSync(join(pkg, "extensions", "profiles"), { recursive: true });
	mkdirSync(projectPi, { recursive: true });
	mkdirSync(agentDir);
	mkdirSync(extra);
	cpSync(new URL("package.json", repo), join(pkg, "package.json"));
	for (const file of ["index.ts", "editor.ts", "panel.ts", "panel.html", "storage.ts", "provenance.ts", "tool-availability.ts"]) {
		cpSync(new URL(`extensions/profiles/${file}`, repo), join(pkg, "extensions", "profiles", file));
	}
	cpSync(new URL("extensions/shared-menu.ts", repo), join(pkg, "extensions", "shared-menu.ts"));
	mkdirSync(join(pkg, "extensions", "subagent"), { recursive: true });
	for (const file of ["session-profiles.ts", "model-picker.ts", "agents.ts"]) {
		cpSync(new URL(`extensions/subagent/${file}`, repo), join(pkg, "extensions", "subagent", file));
	}
	// Profile folders under profiles/ are local and gitignored; copy only the fixtures this test uses.
	const repoProfiles = fileURLToPath(new URL("profiles", repo));
	mkdirSync(join(pkg, "profiles"), { recursive: true });
	for (const name of ["embedded", "webdev"]) {
		const source = join(repoProfiles, name);
		if (existsSync(source)) cpSync(source, join(pkg, "profiles", name), { recursive: true, filter: (path) => basename(path) !== "filters.json" });
	}
	for (const name of ["webdev", "embedded"]) {
		const prompts = join(profilePath(name), "prompts");
		mkdirSync(prompts, { recursive: true });
		writeFileSync(join(prompts, `${name}-test.md`), "Test-only profile prompt.\n");
	}
	writeJson(join(extra, "package.json"), { name: "extra-package", version: "1.0.0", private: true });
	writeJson(join(agentDir, "settings.json"), { packages: [pkg] });
	writeJson(path, initial);

	async function open({ label, trusted = true, history = false, waitForIdle = async () => {}, custom, input, select, reload, panel = false }) {
		const settingsManager = SettingsManager.create(cwd, agentDir);
		settingsManager.setProjectTrusted(trusted);
		const sessionManager = SessionManager.inMemory(cwd);
		if (history) sessionManager.appendMessage({ role: "user", content: "Earlier message", timestamp: 1 });
		const { session } = await createAgentSession({ cwd, agentDir, settingsManager, sessionManager });
		opened.push(session);
		const notifications = [];
		const controls = [];
		const statuses = new Map();
		const panels = [];
		const cards = [];
		globalThis.pichamber = label === "cli" ? undefined : {
			async control(_ctx, control) { controls.push(control); },
			...(panel ? { async panel(_ctx, value) { panels.push(value); }, async card(_ctx, value) { cards.push(value); } } : {}),
		};
		await session.bindExtensions({
			mode: custom ? "tui" : "rpc",
			uiContext: {
				custom, input, select,
				notify(text, level) { notifications.push({ text, level }); },
				setStatus(key, value) { statuses.set(key, value); },
				theme: { fg(color, text) { assert.equal(color, "dim"); return text; } },
			},
			commandContextActions: { reload: reload ?? (() => session.reload()), waitForIdle },
			onError(event) { assert.fail(`${label}: ${JSON.stringify(event)}`); },
		});
		return { session, sessionManager, controls, notifications, statuses, panels, cards };
	}

	function expectResources({ session }, profile) {
		const tools = new Set(session.getAllTools().map(({ name }) => name));
		const activeTools = new Set(session.getActiveToolNames());
		const prompts = new Set(session.promptTemplates.map(({ name }) => name));
		const skills = new Set(session.resourceLoader.getSkills().skills.map(({ name }) => name));
		for (const [name, tool, skill, prompt] of [
			["webdev", "http_check", "web-accessibility", "webdev-test"],
			["embedded", "serial_ports", "embedded-c", "embedded-test"],
		]) {
			assert.equal(tools.has(tool), name === profile, tool);
			assert.equal(activeTools.has(tool), name === profile, `active ${tool}`);
			assert.equal(skills.has(skill), name === profile, skill);
			assert.equal(prompts.has(prompt), name === profile, prompt);
		}
	}

	const untrusted = await open({ label: "untrusted", trusted: false });
	assert.deepEqual(untrusted.controls.at(-1), { id: "profile", remove: true });
	await untrusted.session.prompt("/profile webdev");
	assert.match(untrusted.notifications.at(-1).text, /Trust this project/);
	assert.deepEqual(readJson(path), initial);

	let releaseIdle;
	let enteredIdle;
	const reachedIdle = new Promise((resolve) => { enteredIdle = resolve; });
	const idleGate = new Promise((resolve) => { releaseIdle = resolve; });
	const primary = await open({ label: "primary", history: true, waitForIdle: () => { enteredIdle(); return idleGate; } });
	const initialId = primary.session.sessionId;
	const initialHistory = primary.sessionManager.getBranch();
	expectResources(primary, "none");
	assert.equal(primary.controls.at(-1).value, "none");
	assert.deepEqual(primary.controls.at(-1).options.map(({ command }) => command), ["profile none", "profile embedded", "profile webdev"]);
	const switching = primary.session.prompt("/profile webdev");
	await Promise.race([reachedIdle, switching.then(() => assert.fail("did not wait for idle"))]);
	assert.deepEqual(readJson(path), initial);
	releaseIdle();
	await switching;
	assert.deepEqual(readJson(path), { ...initial, packages: [keep, profilePath("webdev")] });
	assert.equal(primary.controls.at(-1).value, "webdev");
	expectResources(primary, "webdev");
	assert.equal(primary.session.sessionId, initialId);
	assert.deepEqual(primary.sessionManager.getBranch(), initialHistory);

	const overridden = { ...initial, packages: [
		{ source: relative(projectPi, profilePath("webdev")), extensions: [], prompts: ["-prompts/other.md"] },
		keep,
	] };
	writeJson(path, overridden);
	await primary.session.prompt("/profile webdev");
	assert.deepEqual(readJson(path), overridden, "Reapply must preserve the package entry and its position");
	assert.equal(primary.session.getAllTools().some(({ name }) => name === "http_check"), false);
	assert.equal(primary.session.promptTemplates.some(({ name }) => name === "webdev-test"), true);
	writeJson(path, { ...initial, packages: [keep, profilePath("webdev")] });
	await primary.session.prompt("/profile webdev");

	const secondary = await open({ label: "cli" });
	expectResources(secondary, "webdev");
	// A project settings editor may store a local package as an object with a relative source.
	writeJson(path, { ...initial, packages: [keep, { source: relative(projectPi, profilePath("webdev")) }] });
	await secondary.session.prompt("/profile embedded");
	assert.deepEqual(readJson(path), { ...initial, packages: [keep, profilePath("embedded")] });
	expectResources(secondary, "embedded");
	expectResources(primary, "webdev");
	await primary.session.extensionRunner.emit({ type: "before_agent_start", prompt: "next turn", systemPrompt: "" });
	assert.match(primary.notifications.at(-1).text, /still runs webdev.*\/profile embedded/);
	globalThis.pichamber = { async control(_ctx, control) { primary.controls.push(control); } };
	await primary.session.prompt("/profile embedded");
	expectResources(primary, "embedded");
	assert.equal(primary.controls.at(-1).value, "embedded");
	await primary.session.prompt("/profile none");
	assert.deepEqual(readJson(path), initial);
	expectResources(primary, "none");
	assert.equal(primary.controls.at(-1).value, "none");

	await primary.session.prompt("/profile unknown");
	assert.deepEqual(readJson(path), initial);
	assert.match(primary.notifications.at(-1).text, /No profile named/);

	for (const raw of ["{ broken", "[]", '{"packages":"not an array"}']) {
		writeFileSync(path, raw);
		await primary.session.prompt("/profile webdev");
		assert.equal(readFileSync(path, "utf8"), raw);
		assert.match(primary.notifications.at(-1).text, /Profile not changed/);
	}
	writeJson(path, initial);
	const looseSkill = join(agentDir, "skills", "local-example");
	mkdirSync(looseSkill, { recursive: true });
	writeFileSync(join(looseSkill, "SKILL.md"), "---\nname: local-example\ndescription: A loose skill\n---\nInstructions.\n");
	mkdirSync(join(agentDir, "prompts"));
	writeFileSync(join(agentDir, "prompts", "local-example.md"), "A loose prompt.\n");
	const inherited = join(tmp, "inherited-package");
	mkdirSync(join(inherited, "skills", "inherited-skill"), { recursive: true });
	mkdirSync(join(inherited, "prompts"));
	writeJson(join(inherited, "package.json"), { name: "inherited-package", private: true });
	writeFileSync(join(inherited, "skills", "inherited-skill", "SKILL.md"), "---\nname: inherited-skill\ndescription: A packaged global skill\n---\nInstructions.\n");
	writeFileSync(join(inherited, "prompts", "inherited-prompt.md"), "An inherited prompt.\n");
	mkdirSync(join(agentDir, "extensions"));
	const provider = (names) => `export default function (pi) { for (const name of ${JSON.stringify(names)}) pi.registerTool({ name, label: name, description: name, parameters: { type: 'object' }, async execute() { return { content: [], details: {} }; } }); }`;
	writeFileSync(join(agentDir, "extensions", "tools.ts"), provider(["test_first", "test_sibling"]));
	writeFileSync(join(agentDir, "extensions", "disabled.ts"), provider(["test_disabled_extension"]));
	const globalSettings = { packages: [pkg, inherited], extensions: ["-extensions/disabled.ts"] };
	writeJson(join(agentDir, "settings.json"), globalSettings);
	const filtersPath = join(profilePath("webdev"), "filters.json");
	const ui = [];
	const custom = async (factory) => await new Promise((resolve) => {
		const view = factory({ terminal: { rows: 40 }, requestRender() {} }, { fg: (_color, text) => text }, {}, resolve);
		const script = ui.shift();
		assert.ok(script, "Unexpected terminal dialog");
		script(view);
	});
	const failure = await open({ label: "cli", reload: async () => { throw new Error("fixture reload failure"); } });
	await failure.session.prompt("/profile embedded");
	assert.deepEqual(readJson(path), { ...initial, packages: [keep, profilePath("embedded")] });
	assert.match(failure.notifications.at(-1).text, /embedded is saved.*Reopen it.*fixture reload failure/);
	assert.equal(failure.notifications.at(-1).level, "error");
	writeJson(path, initial);

	const inputs = [];
	const selections = [];
	const terminal = await open({
		label: "cli", custom,
		async input(title) {
			const next = inputs.shift();
			assert.ok(next, `Unexpected input: ${title}`);
			assert.equal(title, next[0]);
			return next[1];
		},
		async select(title, options) {
			const next = selections.shift();
			assert.ok(next, `Unexpected select: ${title}`);
			assert.match(title, next[0]);
			assert.equal(options[0], "Cancel");
			assert.ok(options.includes(next[1]));
			return next[1];
		},
	});
	assert.equal(terminal.statuses.get("project-profile"), "Profile: None");
	await terminal.session.prompt("/profile webdev");
	assert.equal(terminal.statuses.get("project-profile"), "Profile: webdev");
	const otherSession = await open({ label: "cli" });
	await otherSession.session.prompt("/profile embedded");
	assert.deepEqual(readJson(path), { ...initial, packages: [keep, profilePath("embedded")] });
	assert.equal(terminal.statuses.get("project-profile"), "Profile: webdev");
	await terminal.session.prompt("/profile webdev");
	const beforeEdit = readJson(path);
	ui.push(
		(view) => { assert.match(view.render(90).join("\n"), /webdev \(active\)/); view.handleInput("e"); },
		(view) => {
			const targets = new Set(["Skill: inherited-skill", "Skill: local-example", "Tool: read", "Prompt: /inherited-prompt", "Prompt: /local-example"]);
			const screen = () => view.render(200).join("\n");
			const selected = () => view.render(200).find((row) => row.startsWith(">"));
			const down = () => view.handleInput("\x1b[B");
			const up = () => view.handleInput("\x1b[A");
			assert.match(screen(), /Pi built-ins — Core harness tools; usually leave on/);
			// Groups start collapsed: expand everything, then return to the top, like a user opening each branch.
			for (let pass = 0; pass < 200 && view.render(200).join("\n").includes("▸"); pass++) {
				const row = selected();
				if (row?.includes("▸")) view.handleInput("\t");
				else down();
			}
			for (let i = 0; i < 30; i++) up();
			let sawPackage = false;
			let sawExtension = false;
			for (let i = 0; i < 80 && (targets.size || !sawPackage || !sawExtension); i++) {
				const row = selected();
				if (row?.includes("webdev (project package)")) {
					sawPackage = true;
					view.handleInput("\t"); // Fold
					assert.match(selected(), /▸ webdev/);
					assert.doesNotMatch(screen(), /Skill: web-accessibility/);
					view.handleInput(" "); // A folded group still toggles all children.
					assert.match(selected(), /\[ \] ▸ webdev/);
					view.handleInput(" ");
					assert.match(selected(), /\[x\] ▸ webdev/);
					view.handleInput(" ");
					view.handleInput("\t"); // Expand back
					down();
					assert.match(selected(), /\[ \].*extensions[/\\]http-check\.ts \(extension\)/);
					view.handleInput(" "); // Keep the tool, but not the skill or prompt.
					assert.match(screen(), /\[~\] ▾ webdev \(project package\)/);
				} else if (row?.includes("tools (extension)")) {
					sawExtension = true;
					view.handleInput(" ");
					down();
					assert.match(selected(), /\[ \] Tool: test_first/);
					down();
					assert.match(selected(), /\[ \] Tool: test_sibling/);
					view.handleInput(" ");
					assert.match(screen(), /\[~\] ▾ tools \(extension\)/);
				} else if (targets.delete(row?.replace(/^>\s+\[x\] /, ""))) {
					view.handleInput(" ");
				}
				down();
			}
			assert.equal(targets.size, 0, `missing: ${[...targets]}`);
			assert.ok(sawPackage && sawExtension, "Expected package and extension groups");
			view.handleInput("\x13"); // Ctrl+S
		},
		(view) => view.handleInput("\x1b"),
	);
	await terminal.session.prompt("/profile");
	assert.equal(ui.length, 0);
	assert.deepEqual(readJson(path), beforeEdit, "Save must not switch or reload");
	assert.equal(terminal.session.getActiveToolNames().includes("read"), true);
	const saved = readJson(filtersPath);
	assert.deepEqual(saved.tools, ["read", "test_first"]);
	assert.ok(saved.skills.includes("./webdev/skills/web-accessibility/SKILL.md"));
	assert.ok(saved.prompts.includes("./webdev/prompts/webdev-test.md"));

	const masks = join(agentDir, "profile-masks");
	const rejected = await open({ label: "cli", waitForIdle: async () => { throw new Error("fixture idle failure"); } });
	await rejected.session.prompt("/profile webdev");
	assert.match(rejected.notifications.at(-1).text, /Profile not changed: .*fixture idle failure/);
	assert.equal(existsSync(masks), false);
	assert.deepEqual(readJson(path), beforeEdit);

	const competingSettings = { ...beforeEdit, quietStartup: false };
	const conflict = await open({ label: "cli", waitForIdle: async () => { writeJson(path, competingSettings); } });
	await conflict.session.prompt("/profile webdev");
	assert.match(conflict.notifications.at(-1).text, /Project settings changed while switching/);
	assert.equal(existsSync(masks), false);
	assert.deepEqual(readJson(path), competingSettings);
	writeJson(path, beforeEdit);

	ui.push(
		(view) => view.handleInput("e"),
		(view) => {
			view.handleInput(" ");
			view.handleInput("\x1b");
			assert.match(view.render(90).join("\n"), /Unsaved changes/);
			view.handleInput("\x1b");
		},
		(view) => view.handleInput("\x1b"),
	);
	await terminal.session.prompt("/profile");
	assert.deepEqual(readJson(filtersPath), saved);

	const otherSave = { ...saved, tools: [...saved.tools, "other-session-tool"] };
	const lock = join(pkg, "profiles", ".profiles.lock");
	ui.push(
		(view) => view.handleInput("e"),
		(view) => {
			view.handleInput(" ");
			mkdirSync(lock); // Simulate another process holding the save lock.
			view.handleInput("s");
			assert.match(view.render(100).join("\n"), /Profile save is locked/);
			assert.deepEqual(readJson(filtersPath), saved);
			rmSync(lock, { recursive: true });
			writeJson(filtersPath, otherSave); // Another editor saves after this one opened.
			view.handleInput("\x13");
			const screen = view.render(100).join("\n");
			assert.match(screen, /Filters changed on disk/);
			assert.match(screen, /\(unsaved\)/);
			assert.deepEqual(readJson(filtersPath), otherSave);
			assert.equal(existsSync(lock), false);
			view.handleInput("\x1b");
			assert.match(view.render(100).join("\n"), /Unsaved changes/);
			view.handleInput("\x1b");
		},
		(view) => view.handleInput("\x1b"),
	);
	await terminal.session.prompt("/profile");
	assert.deepEqual(readJson(filtersPath), otherSave);
	writeJson(filtersPath, saved);

	ui.push((view) => view.handleInput("\r")); // Enter reapplies the highlighted profile.
	await terminal.session.prompt("/profile");
	assert.equal(terminal.session.getActiveToolNames().includes("read"), false);
	assert.equal(terminal.session.getActiveToolNames().includes("http_check"), true);
	assert.equal(terminal.session.getActiveToolNames().includes("test_first"), false);
	assert.equal(terminal.session.getActiveToolNames().includes("test_sibling"), true);
	assert.equal(terminal.session.getAllTools().some(({ name }) => name === "test_disabled_extension"), false);
	assert.deepEqual(terminal.session.resourceLoader.getSkills().skills.map(({ name }) => name), []);
	assert.deepEqual(terminal.session.promptTemplates.map(({ name }) => name), []);
	const reopened = await open({ label: "cli" });
	assert.equal(reopened.session.getActiveToolNames().includes("read"), false);
	assert.equal(reopened.session.getActiveToolNames().includes("http_check"), true);
	ui.push(
		(view) => view.handleInput("e"),
		(view) => {
			// Groups start collapsed; expand everything, return to the top, then walk to the filtered read tool.
			for (let pass = 0; pass < 100 && view.render(90).join("\n").includes("▸"); pass++) {
				const row = view.render(90).find((r) => r.startsWith(">"));
				if (row?.includes("▸")) view.handleInput("\t");
				else view.handleInput("j");
			}
			for (let i = 0; i < 30; i++) view.handleInput("\x1b[A");
			for (let i = 0; i < 30; i++) {
				if (view.render(90).some((row) => /^>\s+\[ \] Tool: read$/.test(row))) {
					view.handleInput(" ");
					view.handleInput("s");
					return;
				}
				view.handleInput("j");
			}
			assert.fail("Filtered tool should remain editable");
		},
		(view) => view.handleInput("\r"),
	);
	await terminal.session.prompt("/profile");
	assert.deepEqual(readJson(filtersPath).tools, ["test_first"]);
	assert.equal(terminal.session.getActiveToolNames().includes("read"), true);
	assert.equal(terminal.session.getActiveToolNames().includes("test_first"), false);
	assert.equal(reopened.session.getActiveToolNames().includes("read"), false, "Other sessions keep their snapshot");
	await terminal.session.prompt("/profile none");
	assert.equal(terminal.statuses.get("project-profile"), "Profile: None");
	assert.deepEqual(readJson(path), initial);
	assert.equal(terminal.session.getActiveToolNames().includes("read"), true);
	assert.equal(terminal.session.getActiveToolNames().includes("http_check"), false);
	assert.equal(terminal.session.getActiveToolNames().includes("test_first"), true);
	assert.deepEqual(terminal.session.resourceLoader.getSkills().skills.map(({ name }) => name).sort(), ["inherited-skill", "local-example"]);
	assert.deepEqual(terminal.session.promptTemplates.map(({ name }) => name).sort(), ["inherited-prompt", "local-example"]);
	assert.deepEqual(readJson(join(agentDir, "settings.json")), globalSettings);

	function hotkeyFor(name, key) {
		return (view) => {
			for (let i = 0; i < 10; i++) {
				const selected = view.render(110).find((line) => line.startsWith("> "));
				if (selected?.slice(2).replace(/ \(active\)$/, "") === name) {
					view.handleInput(key);
					return;
				}
				view.handleInput("j");
			}
			assert.fail(`Could not highlight ${name}`);
		};
	}

	inputs.push(["New profile name", undefined], ["New profile name", "../escape"], ["New profile name", "scratch"], ["New profile name", "scratch"]);
	ui.push(
		hotkeyFor("None", "a"),
		hotkeyFor("None", "a"),
		hotkeyFor("None", "a"),
		hotkeyFor("scratch", "a"),
		(view) => {
			assert.deepEqual(readJson(path), initial, "Creating must not select the profile");
			const manifest = readJson(join(profilePath("scratch"), "package.json"));
			assert.equal(manifest.name, "profile-scratch");
			assert.equal(manifest.private, true);
			assert.equal(existsSync(join(pkg, "escape")), false);
			hotkeyFor("scratch", "\r")(view);
		},
	);
	await terminal.session.prompt("/profile");
	assert.equal(inputs.length, 0);
	assert.deepEqual(readJson(path).packages, [keep, profilePath("scratch")]);
	assert.deepEqual(terminal.session.resourceLoader.getExtensions().errors, [], "An empty profile isn't an extension entrypoint");
	assert.ok(terminal.notifications.some(({ text }) => /already in use/.test(text)));

	ui.push(hotkeyFor("scratch", "r"), hotkeyFor("scratch", "d"), (view) => view.handleInput("\x1b"));
	await terminal.session.prompt("/profile");
	assert.equal(terminal.notifications.at(-1).text, "Switch to None or another profile first.");
	assert.equal(existsSync(profilePath("scratch")), true);
	await terminal.session.prompt("/profile none");

	const ownPrompt = join(profilePath("scratch"), "prompts", "notes.md");
	mkdirSync(join(profilePath("scratch"), "prompts"));
	writeFileSync(ownPrompt, "Keep all the profile's files on rename.\n");
	writeJson(join(profilePath("scratch"), "filters.json"), { skills: [], tools: ["bash"], prompts: ["./scratch/prompts/notes.md"] });
	inputs.push(["Rename scratch", "webdev"], ["Rename scratch", "renamed"]);
	ui.push(hotkeyFor("scratch", "r"), hotkeyFor("scratch", "r"), (view) => {
		assert.match(view.render(110).join("\n"), /^> renamed$/m);
		view.handleInput("\x1b");
	});
	await terminal.session.prompt("/profile");
	assert.equal(inputs.length, 0);
	assert.equal(existsSync(profilePath("scratch")), false);
	assert.equal(readFileSync(join(profilePath("renamed"), "prompts", "notes.md"), "utf8"), "Keep all the profile's files on rename.\n");
	assert.deepEqual(readJson(join(profilePath("renamed"), "filters.json")), { skills: [], tools: ["bash"], prompts: ["./renamed/prompts/notes.md"] });

	selections.push([/Permanently delete renamed/, "Cancel"], [/Permanently delete renamed/, "Delete renamed"]);
	ui.push(hotkeyFor("renamed", "d"), hotkeyFor("renamed", "d"), (view) => {
		assert.doesNotMatch(view.render(110).join("\n"), /renamed/);
		view.handleInput("\x1b");
	});
	await terminal.session.prompt("/profile");
	assert.equal(selections.length, 0);
	assert.equal(existsSync(profilePath("renamed")), false);
	assert.ok(existsSync(profilePath("embedded")) && existsSync(profilePath("webdev")));
	assert.deepEqual(readJson(path), initial);
	assert.equal(existsSync(lock), false);

	// PiChamber: the Profiles panel, and the commands its buttons run.
	const untrustedPanel = await open({ label: "untrusted", trusted: false, panel: true });
	assert.deepEqual(untrustedPanel.panels.at(-1), { id: "dotpi-profiles", remove: true });
	const offered = [];
	const chamber = await open({ label: "chamber", panel: true, async select(_title, options) { offered.push(options); return options.at(-1); } });
	const shown = () => chamber.panels.at(-1);
	const profile = (name) => shown().body.data.profiles.find((entry) => entry.name === name);
	const leaves = (nodes) => nodes.flatMap((node) => node.c ? leaves(node.c) : [node]);
	const maskOf = ({ count }, hidden) => {
		const digits = new Array(Math.max(1, Math.ceil(count / 4))).fill(0);
		for (const i of hidden) digits[i >> 2] |= 1 << (i & 3);
		return digits.map((digit) => digit.toString(16)).join("");
	};
	assert.equal(shown().id, "dotpi-profiles");
	assert.equal(shown().title, "Profiles");
	assert.equal(shown().badge, null);
	assert.equal(shown().attention, null);
	assert.match(shown().body.html, /pichamber\.run\(/);
	assert.ok(Buffer.byteLength(JSON.stringify(shown().body)) < 256 * 1024, "PiChamber's panel limit");
	assert.equal(shown().body.data.active, null);
	assert.deepEqual(shown().body.data.profiles.map(({ name }) => name), ["embedded", "webdev"]);
	const webdev = profile("webdev");
	assert.equal(leaves(webdev.tree).length, webdev.count);
	const hidden = leaves(webdev.tree).filter(({ i }) => webdev.off.includes(i)).map(({ k, l }) => `${k}: ${l}`);
	const kept = readJson(filtersPath);
	assert.equal(hidden.length, kept.skills.length + kept.tools.length + kept.prompts.length);
	assert.ok(hidden.includes("Tool: test_first") && hidden.includes("Skill: web-accessibility") && !hidden.includes("Tool: read"));

	await chamber.session.prompt("/profile --create ../escape");
	assert.equal(shown().body.data.notice.tone, "error");
	assert.equal(existsSync(join(pkg, "escape")), false);
	await chamber.session.prompt("/profile --create scratch");
	assert.deepEqual(shown().body.data.notice, { tone: "info", text: "Created scratch. It is not selected until you use it." });
	assert.equal(readJson(join(profilePath("scratch"), "package.json")).name, "profile-scratch");
	assert.ok(chamber.controls.at(-1).options.some(({ command }) => command === "profile scratch"));
	assert.deepEqual(readJson(path), initial, "Creating must not select the profile");
	await chamber.session.prompt("/profile --create scratch");
	assert.match(shown().body.data.notice.text, /already in use/);
	await chamber.session.prompt("/profile --rename scratch webdev");
	assert.equal(shown().body.data.notice.tone, "error");
	await chamber.session.prompt("/profile --rename scratch renamed");
	assert.match(shown().body.data.notice.text, /Renamed scratch to renamed/);
	assert.deepEqual(shown().body.data.profiles.map(({ name }) => name), ["embedded", "renamed", "webdev"]);
	assert.equal(existsSync(profilePath("scratch")), false);

	const before = profile("renamed");
	const read = leaves(before.tree).find(({ k, l }) => k === "Tool" && l === "read").i;
	const renamedFilters = join(profilePath("renamed"), "filters.json");
	await chamber.session.prompt(`/profile --save renamed ${before.rev} ${maskOf(before, [read]).slice(1)}`);
	assert.match(shown().body.data.notice.text, /does not match this profile/);
	assert.equal(existsSync(renamedFilters), false);
	await chamber.session.prompt(`/profile --save renamed ${before.rev} ${maskOf(before, [read])}`);
	assert.deepEqual(shown().body.data.notice, { tone: "info", saved: "renamed", text: "Saved renamed. Use it to apply the changes." });
	assert.deepEqual(readJson(renamedFilters), { skills: [], tools: ["read"], prompts: [] });
	assert.deepEqual(profile("renamed").off, [read]);
	assert.notEqual(profile("renamed").rev, before.rev);
	// A page drawn before that save must not write its older list over it.
	await chamber.session.prompt(`/profile --save renamed ${before.rev} ${maskOf(before, [])}`);
	assert.match(shown().body.data.notice.text, /changed after the panel loaded it/);
	assert.deepEqual(readJson(renamedFilters).tools, ["read"]);
	assert.equal(chamber.notifications.length, 0, "The panel shows these outcomes, not the chat");

	await chamber.session.prompt("/profile renamed");
	assert.equal(shown().badge, "renamed");
	assert.equal(shown().body.data.active, "renamed");
	assert.equal(chamber.session.getActiveToolNames().includes("read"), false);
	for (const command of ["/profile --delete renamed", "/profile --rename renamed other"]) {
		await chamber.session.prompt(command);
		assert.deepEqual(shown().body.data.notice, { tone: "error", text: "Switch to None or another profile first." });
	}
	assert.equal(existsSync(profilePath("renamed")), true);

	// Another session switches the project: say so once, and keep it in the panel.
	writeJson(path, { ...initial, packages: [keep, profilePath("webdev")] });
	const stale = () => chamber.notifications.filter(({ text }) => /still runs renamed/.test(text)).length;
	for (let turn = 0; turn < 3; turn++) {
		await chamber.session.extensionRunner.emit({ type: "before_agent_start", prompt: "next turn", systemPrompt: "" });
	}
	assert.equal(stale(), 1);
	for (let i = 0; i < 100 && shown().attention !== "warning"; i++) await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(shown().attention, "warning");
	assert.equal(shown().body.data.project, "webdev");
	assert.equal(shown().body.data.active, "renamed");

	await chamber.session.prompt("/profile none");
	assert.deepEqual(readJson(path), initial);
	assert.equal(shown().attention, null);
	await chamber.session.prompt("/profile --delete missing");
	assert.match(shown().body.data.notice.text, /No profile named "missing"/);
	await chamber.session.prompt("/profile --delete renamed");
	assert.deepEqual(shown().body.data.notice, { tone: "info", text: "Deleted renamed." });
	assert.equal(existsSync(profilePath("renamed")), false);
	assert.deepEqual(shown().body.data.profiles.map(({ name }) => name), ["embedded", "webdev"]);
	await chamber.session.prompt("/profile --bogus");
	assert.match(shown().body.data.notice.text, /Unknown option --bogus/);

	// The dialog's last entry and /profile --manage post the card that opens the panel on a phone.
	await chamber.session.prompt("/profile");
	assert.deepEqual(offered.at(-1), ["none", "embedded", "webdev", "Manage profiles…"]);
	await chamber.session.prompt("/profile --manage");
	assert.equal(chamber.cards.length, 2);
	assert.deepEqual(chamber.cards.at(-1).actions, [{ label: "Open Profiles", open: { panel: "dotpi-profiles" } }]);
	assert.deepEqual(readJson(path), initial);
	assert.equal(existsSync(lock), false);
	console.log("Profile integration checks passed: switching, editing, creation, renaming, deletion, filters, restoration and the PiChamber panel.");
} finally {
	for (const session of opened) session.dispose();
	rmSync(tmp, { recursive: true, force: true });
}
