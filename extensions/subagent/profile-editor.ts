import { Key, matchesKey } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { list, type Menu } from "../shared-menu.js";
import { applySubagentProfile, copyProfile, deleteProfile, defineProfile, readProfileDefinitions, renameProfile, saveProfileEdit } from "./model-picker.js";
import { discoverAgents } from "./agents.js";
import { BUILTIN_PROFILES, formatProfileModelSpec, readSessionProfile, resolveProfileModel, setAllProfileModels, splitModelSpec } from "./session-profiles.js";
import { pickProfileModel, pickProfileThinking } from "./profile-model-picker.js";

/**
 * Terminal config editor for subagent profiles: /subagent-profile --config.
 * Same menu shell and keys as the project-profile editor: ↑/↓ (k/j) move,
 * Enter applies, a adds, c copies, e edits, r renames, d deletes, Esc closes.
 * Built-ins can be used or copied. Edits refresh an explicitly selected profile
 * in this session only.
 */
const PER_AGENT = "Per-agent settings";
const SHARED = "One model for all agents";
const CONVERT = "Convert to per-agent settings";

function perAgentDefinition(ctx: ExtensionCommandContext, model: string): Record<string, string> {
	const agents = discoverAgents(ctx.cwd, "user").agents;
	if (!agents.length) throw new Error("No installed user agents to add to this profile.");
	const spec = formatProfileModelSpec(model, "inherit", ctx.modelRegistry.getAll());
	return Object.fromEntries(agents.map(({ name }) => [name, spec]));
}

export async function openProfileConfig(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
	let highlighted: string | undefined;
	let notice: string | undefined;
	for (;;) {
		const config = readProfileDefinitions();
		const sessionProfile = readSessionProfile(ctx)?.profile;
		const active = sessionProfile ?? config.defaultProfile;
		const user = Object.keys(config.raw.profiles ?? {});
		// Rows: editable profiles followed by read-only built-ins.
		const rows = [...user, ...Object.keys(BUILTIN_PROFILES).filter((name) => !user.includes(name))];
		const menu: Menu = {
			title: "Subagent profiles",
			help: `↑/↓ move   Enter use   a add   c copy   e edit   r rename   d delete   Esc close${active ? `   (${sessionProfile ? "session" : "default"}: ${active})` : ""}`,
			get notice() { return notice; },
			length: rows.length,
			initial: rows.indexOf(highlighted ?? active ?? ""),
			wrap: true,
			row: (index) => {
				const name = rows[index];
				const definition = config.profiles[name];
				const spec = typeof definition === "string" ? definition : `${Object.keys(definition).length} agents`;
				return `${name === active ? "* " : ""}${name}${builtin(name, user) ? " (built-in)" : ""}${name === config.defaultProfile ? " (default)" : ""} — ${spec}`;
			},
		};
		const choice = await list<{ kind: "use" | "add" | "copy" | "edit" | "rename" | "delete"; name: string }>(ctx, menu, (data, index, done) => {
			const name = rows[index];
			if (matchesKey(data, Key.escape)) { done(undefined); return; }
			if (matchesKey(data, Key.enter)) { done({ kind: "use", name }); return; }
			if (matchesKey(data, "a")) { done({ kind: "add", name }); return; }
			if (matchesKey(data, "c")) { done({ kind: "copy", name }); return; }
			if (builtin(name, user)) return;
			if (matchesKey(data, "e")) { done({ kind: "edit", name }); return; }
			if (matchesKey(data, "r")) { done({ kind: "rename", name }); return; }
			if (matchesKey(data, "d")) { done({ kind: "delete", name }); return; }
		});
		if (!choice) return;
		highlighted = choice.name;
		notice = undefined;
		try {
			if (choice.kind === "use") {
				notice = (await applySubagentProfile(pi, ctx, choice.name)).split("\n", 1)[0];
				continue; // stay open so the user can try another one
			}
			if (choice.kind === "add") {
				const name = (await ctx.ui.input("New profile name", "e.g. cheap-review"))?.trim();
				if (!name) continue;
				const kind = await ctx.ui.select(`Create ${name}`, [PER_AGENT, SHARED]);
				if (kind !== PER_AGENT && kind !== SHARED) continue;
				const spec = await pickProfileModel(ctx, `Model for ${name}`, "openai/gpt-6.2-sol");
				if (!spec) continue;
				await defineProfile(name, kind === PER_AGENT ? perAgentDefinition(ctx, spec) : spec, "create");
				highlighted = name;
				notice = `Created ${name}.`;
				continue;
			}
			if (choice.kind === "copy") {
				const name = (await ctx.ui.input(`Copy ${choice.name} as`, "e.g. cheap-review"))?.trim();
				if (!name) continue;
				await copyProfile(choice.name, name);
				highlighted = name;
				notice = `Copied ${choice.name} to ${name}.`;
				continue;
			}
			if (choice.kind === "rename") {
				assertNotActive(choice.name, readSessionProfile(ctx)?.profile);
				const next = (await ctx.ui.input(`Rename ${choice.name}`, choice.name))?.trim();
				if (!next) continue;
				await renameProfile(choice.name, next);
				highlighted = next;
				notice = `Renamed ${choice.name} to ${next}.`;
				continue;
			}
			if (choice.kind === "delete") {
				assertNotActive(choice.name, readSessionProfile(ctx)?.profile);
				const remove = `Delete ${choice.name}`;
				const answer = await ctx.ui.select(`Permanently delete ${choice.name}? Projects and defaults using it lose it.`, ["Cancel", remove]);
				if (answer !== remove) continue;
				await deleteProfile(choice.name);
				const index = rows.indexOf(choice.name);
				highlighted = rows[index + 1] ?? rows[index - 1];
				notice = `Deleted ${choice.name}.`;
				continue;
			}
			if (choice.kind === "edit") {
				const definition = readProfileDefinitions().profiles[choice.name];
				if (!definition) throw new Error(`No profile named "${choice.name}".`);
				if (typeof definition === "string") {
					const action = await ctx.ui.select(`Edit ${choice.name}`, ["Change shared model", CONVERT]);
					if (action === CONVERT) {
						const map = perAgentDefinition(ctx, definition);
						await saveProfileEdit(pi, ctx, choice.name, map);
						await editMapProfile(pi, ctx, choice.name, map);
					} else if (action === "Change shared model") {
						const next = await pickProfileModel(ctx, `Model for ${choice.name}`, definition);
						if (!next || next === definition) continue;
						await saveProfileEdit(pi, ctx, choice.name, next);
					} else continue;
				} else if (!(await editMapProfile(pi, ctx, choice.name, definition))) continue;
				notice = `Updated ${choice.name}.`;
				continue;
			}
		} catch (error) {
			notice = error instanceof Error ? error.message : String(error);
		}
	}
}

function builtin(name: string, user: string[]) { return name in BUILTIN_PROFILES && !user.includes(name); }

function assertNotActive(name: string, active: string | null | undefined): void {
	if (active === name) throw new Error(`Switch this session away from ${name} first, then delete or rename it.`);
}

async function editMapProfile(pi: ExtensionAPI, ctx: ExtensionCommandContext, name: string, definition: Record<string, string>): Promise<boolean> {
	let highlighted = 0;
	let changed = false;
	for (;;) {
		const entries = Object.entries(definition);
		const menu: Menu = {
			title: `Edit ${name} — agent map`,
			help: "↑/↓ move   Enter edit   t thinking only   Esc back",
			length: entries.length + 1,
			initial: highlighted,
			wrap: true,
			row: (index) => {
				if (index === 0) return "Set all";
				const [agent, spec] = entries[index - 1];
				return `${agent} — ${spec}`;
			},
		};
		const selection = await list<{ index: number; thinkingOnly: boolean }>(ctx, menu, (data, index, done) => {
			if (matchesKey(data, Key.escape)) { done(undefined); return; }
			if (matchesKey(data, Key.enter)) done({ index, thinkingOnly: false });
			else if (index > 0 && matchesKey(data, "t")) done({ index, thinkingOnly: true });
		});
		if (!selection) return changed;
		const { index: selected, thinkingOnly } = selection;
		highlighted = selected;
		try {
			let updated: Record<string, string>;
			if (selected === 0) {
				const current = splitModelSpec(entries[0][1], ctx.modelRegistry.getAll()).target;
				const next = await pickProfileModel(ctx, `Set model for all agents in ${name}`, current);
				if (!next) continue;
				updated = setAllProfileModels(definition, next, ctx.modelRegistry.getAll());
			} else {
				const [agent, spec] = entries[selected - 1];
				let next: string | undefined;
				if (thinkingOnly) {
					const models = ctx.modelRegistry.getAll();
					const { target } = splitModelSpec(spec, models);
					next = await pickProfileThinking(ctx, resolveProfileModel(target, models), target);
				} else {
					next = await pickProfileModel(ctx, `Model for ${agent} in ${name}`, spec, true);
				}
				if (!next || next === spec) continue;
				updated = { ...definition, [agent]: next };
			}
			await saveProfileEdit(pi, ctx, name, updated);
			definition = updated;
			changed = true;
		} catch (error) {
			ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
		}
	}
}
