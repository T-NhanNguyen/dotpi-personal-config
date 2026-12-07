import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { editProfile, pickProfile } from "./editor.js";
import { applyMatchingSubagentProfile } from "../subagent/model-picker.js";
import { filtersFromMask, publishPanel, revisionOf, showPanelCard, type Editable, type Notice, type PanelHost } from "./panel.js";
import { toolParents, UNAVAILABLE } from "./provenance.js";
import { registerProfileToolFilter } from "./tool-availability.ts";
import { activeSelection, createProfile, deleteProfile, GROUPS, listProfileResources, listProfiles, readFilters, readMaskedTools, renameProfile, saveFilters, writeProfile, type Resource } from "./storage.js";

const MAX_COMPOSER_PROFILES = 11; // The twelfth option is None.
const MANAGE = "Manage profiles…";
type Choice = { value: string; label: string; command: string };
type Control = { id: string; remove: true } | {
	id: string; kind: "cycle"; label: string; description: string; value: string; options: Choice[];
};

function chamberHost() {
	return globalThis as typeof globalThis & {
		__PICHAMBER__?: unknown;
		pichamber?: PanelHost & { control?: (ctx: ExtensionContext, control: Control) => Promise<void> };
	};
}

function isTerminal(ctx: ExtensionContext) {
	const chamber = chamberHost();
	return ctx.mode === "tui" && !chamber.pichamber && !chamber.__PICHAMBER__;
}

async function publishControl(ctx: ExtensionContext, trusted: boolean, loaded: string | undefined) {
	const chamber = chamberHost().pichamber;
	if (typeof chamber?.control !== "function") return;
	const profiles = trusted ? listProfiles() : [];
	if (!profiles.length) {
		await chamber.control(ctx, { id: "profile", remove: true });
		return;
	}
	const visible = profiles.slice(0, MAX_COMPOSER_PROFILES);
	if (loaded && profiles.includes(loaded) && !visible.includes(loaded)) visible[visible.length - 1] = loaded;
	const options = [
		{ value: "none", label: "None", command: "profile none" },
		...visible.map((name) => ({ value: name, label: name, command: `profile ${name}` })),
	];
	await chamber.control(ctx, {
		id: "profile", kind: "cycle", label: "Profile",
		description: "Skills, extensions, and prompts for this project",
		value: loaded && visible.includes(loaded) ? loaded : "none",
		options,
	});
}

export default function (pi: ExtensionAPI) {
	let loaded: ReturnType<typeof activeSelection> = { name: undefined, mask: undefined };
	let disabledTools: ReadonlySet<string> | undefined;
	const removedTools = new Set<string>();
	let warned: string | undefined;
	registerProfileToolFilter(pi, () => disabledTools);

	/** What a profile can hide here, with its saved filters: the rows of the terminal editor and of the panel. */
	async function editable(cwd: string, name: string): Promise<Editable> {
		const { filters: saved, revision } = readFilters(name);
		const available = await listProfileResources(cwd, name);
		const tools = new Map(pi.getAllTools().map(({ name, sourceInfo }) => [name, sourceInfo]));
		for (const name of new Set([...pi.getActiveTools(), ...removedTools])) {
			available.push({ group: "tools", id: name, label: name, parents: toolParents(name, tools.get(name)) });
		}
		const rows = new Map<string, Resource>();
		for (const row of available) rows.set(`${row.group}:${row.id}`, row);
		for (const group of GROUPS) {
			for (const id of saved[group]) {
				const key = `${group}:${id}`;
				if (!rows.has(key)) rows.set(key, { group, id, label: id, parents: [UNAVAILABLE] });
			}
		}
		const resources = [...rows.values()].sort((a, b) => GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group) || a.label.localeCompare(b.label));
		return { saved, revision, resources };
	}

	/** Declares the composer control and the panel again, from what is on disk now. */
	async function publish(ctx: ExtensionContext, notice?: Notice) {
		const trusted = ctx.isProjectTrusted();
		await publishControl(ctx, trusted, loaded.name);
		let project = loaded.name;
		try {
			if (trusted) project = activeSelection(ctx.cwd).name;
		} catch {
			// Unreadable settings: the next switch reports them.
		}
		await publishPanel(
			chamberHost().pichamber, ctx,
			{ trusted, loaded: loaded.name, project, profiles: trusted ? listProfiles() : [], notice },
			(name) => editable(ctx.cwd, name),
		);
	}

	function assertUnused(cwd: string, name: string) {
		if (loaded.name === name || activeSelection(cwd).name === name) throw new Error("Switch to None or another profile first.");
	}

	function filterTools() {
		const disabled = disabledTools;
		if (!disabled?.size) return;
		const active = pi.getActiveTools();
		const kept = active.filter((tool) => !disabled.has(tool));
		if (active.length !== kept.length) {
			pi.setActiveTools(kept);
			for (const tool of active) if (disabled.has(tool)) removedTools.add(tool);
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		const terminal = isTerminal(ctx);
		disabledTools = undefined;
		try {
			const trusted = ctx.isProjectTrusted();
			loaded = trusted ? activeSelection(ctx.cwd) : { name: undefined, mask: undefined };
			disabledTools = new Set(loaded.name ? readMaskedTools(loaded.mask) : []);
			filterTools();
			if (terminal) ctx.ui.setStatus("project-profile", ctx.ui.theme.fg("dim", `Profile: ${loaded.name ?? "None"}`));
			warned = undefined;
			await publish(ctx);
		} catch (error) {
			if (terminal) ctx.ui.setStatus("project-profile", ctx.ui.theme.fg("dim", "Profile: unavailable"));
			ctx.ui.notify(`Profiles: ${String(error)}`, "error");
		}
	});

	pi.on("session_shutdown", () => {
		// Reload carries the previous active tool list forward. Restore only names
		// this profile removed so a switch to None inherits the prior list again.
		if (removedTools.size) pi.setActiveTools([...new Set([...pi.getActiveTools(), ...removedTools])]);
		removedTools.clear();
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (!ctx.isProjectTrusted()) return;
		filterTools();
		const disabled = disabledTools;
		if (event.systemPromptOptions && disabled?.size) {
			event.systemPromptOptions.selectedTools = event.systemPromptOptions.selectedTools.filter((tool) => !disabled.has(tool));
		}
		let current: ReturnType<typeof activeSelection>;
		try {
			current = activeSelection(ctx.cwd);
		} catch {
			return;
		}
		if (current.name !== loaded.name || current.mask !== loaded.mask) {
			const detail = current.name !== loaded.name
				? `Project profile is now ${current.name ?? "none"}; this session still runs ${loaded.name ?? "none"}.`
				: `This session hasn't loaded the latest ${current.name ?? "project"} profile settings.`;
			// PiChamber keeps a notice as a row in the chat, so say it once per
			// change there. The panel shows it until this session loads the change.
			const change = `${current.name ?? ""}\n${current.mask ?? ""}`;
			const chamber = chamberHost().pichamber;
			if (!chamber || warned !== change) ctx.ui.notify(`${detail} Run /profile ${current.name ?? "none"} to load it.`, "warning");
			if (chamber && warned !== change) void publish(ctx).catch(() => {});
			warned = change;
		}
	});

	pi.on("tool_call", (event) => {
		if (disabledTools?.has(event.toolName)) return { block: true, reason: `Disabled in the ${loaded.name} profile.` };
	});

	async function chooseInTerminal(ctx: ExtensionCommandContext) {
		let highlighted = loaded.name;
		for (;;) {
			const choice = await pickProfile(ctx, ["none", ...listProfiles()], highlighted, loaded.name);
			if (!choice) return;
			if (choice.kind === "switch") return choice.name;
			try {
				if (choice.kind === "add") {
					const entered = await ctx.ui.input("New profile name", "e.g. firmware-review");
					if (entered === undefined) continue;
					const name = entered.trim();
					createProfile(name);
					highlighted = name;
					ctx.ui.notify(`Created ${name}. Press Enter to select it or e to edit it.`, "info");
					continue;
				}
				highlighted = choice.name;
				if (choice.kind === "rename" || choice.kind === "delete") {
					assertUnused(ctx.cwd, choice.name);
					if (choice.kind === "rename") {
						const entered = await ctx.ui.input(`Rename ${choice.name}`, choice.name);
						if (entered === undefined) continue;
						const name = entered.trim();
						if (name === choice.name) continue;
						renameProfile(ctx.cwd, choice.name, name);
						highlighted = name;
						ctx.ui.notify(`Renamed ${choice.name} to ${name}. Projects using the old name must select the new name.`, "info");
					} else {
						const remove = `Delete ${choice.name}`;
						const answer = await ctx.ui.select(`Permanently delete ${choice.name} and all its files? Other projects may use it.`, ["Cancel", remove]);
						if (answer !== remove) continue;
						deleteProfile(ctx.cwd, choice.name);
						highlighted = loaded.name;
						ctx.ui.notify(`Deleted ${choice.name}.`, "info");
					}
					continue;
				}
				const { saved, revision, resources } = await editable(ctx.cwd, choice.name);
				const savedChanges = await editProfile(ctx, choice.name, resources, saved, (filters) => {
					saveFilters(choice.name, filters, revision);
				});
				if (savedChanges) ctx.ui.notify(`Saved ${choice.name}. Select it to apply your changes.`, "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		}
	}

	/**
	 * `/profile --create|--rename|--delete|--save`: what the PiChamber panel's
	 * buttons run. A profile name cannot start with a dash, so an option never
	 * reads as one.
	 */
	async function manage(action: string, [name = "", second = "", third = ""]: string[], ctx: ExtensionCommandContext) {
		let notice: Notice;
		try {
			if (!["create", "rename", "delete", "save"].includes(action)) throw new Error(`Unknown option --${action}.`);
			if (action === "create") {
				createProfile(name);
				notice = { tone: "info", text: `Created ${name}. It is not selected until you use it.` };
			} else if (!listProfiles().includes(name)) {
				throw new Error(`No profile named "${name}".`);
			} else if (action === "rename") {
				assertUnused(ctx.cwd, name);
				renameProfile(ctx.cwd, name, second);
				notice = { tone: "info", text: `Renamed ${name} to ${second}. Projects that used the old name must select the new one.` };
			} else if (action === "delete") {
				assertUnused(ctx.cwd, name);
				deleteProfile(ctx.cwd, name);
				notice = { tone: "info", text: `Deleted ${name}.` };
			} else {
				const current = await editable(ctx.cwd, name);
				if (revisionOf(current) !== second) throw new Error(`${name} changed after the panel loaded it, so nothing was saved. Check the list and save again.`);
				saveFilters(name, filtersFromMask(current.resources, third), current.revision);
				notice = { tone: "info", saved: name, text: loaded.name === name ? `Saved ${name}. Apply it again to load the changes into this session.` : `Saved ${name}. Use it to apply the changes.` };
			}
		} catch (error) {
			notice = { tone: "error", text: error instanceof Error ? error.message : String(error) };
		}
		// The panel shows the outcome. Without a panel, say it.
		if (typeof chamberHost().pichamber?.panel !== "function") ctx.ui.notify(notice.text, notice.tone);
		await publish(ctx, notice);
	}

	/** PiChamber with panels and cards: where the profiles are managed. */
	function panelHost() {
		const chamber = chamberHost().pichamber;
		return chamber && typeof chamber.panel === "function" && typeof chamber.card === "function" ? chamber : undefined;
	}

	async function chooseInDialog(ctx: ExtensionCommandContext) {
		const panel = panelHost();
		const profiles = ["none", ...listProfiles()];
		const choice = await ctx.ui.select("Profile for this project", panel ? [...profiles, MANAGE] : profiles);
		if (choice !== MANAGE || !panel) return choice;
		await showPanelCard(panel, ctx);
	}

	pi.registerCommand("profile", {
		description: "Switch a project profile. In the terminal picker: e edit, a add, r rename, d delete. In PiChamber: /profile --manage.",
		handler: async (args, ctx) => {
			if (!ctx.isProjectTrusted()) {
				ctx.ui.notify("Trust this project before switching profiles.", "warning");
				return;
			}
			const option = /^--([a-z]+)(?:\s+(.*))?$/.exec(args.trim());
			if (option && option[1] !== "manage") return manage(option[1], (option[2] ?? "").split(/\s+/).filter(Boolean), ctx);
			let target: string | undefined;
			try {
				const terminal = ctx.hasUI && isTerminal(ctx);
				const panel = option ? panelHost() : undefined;
				if (panel) {
					// A phone has no rail: the card's button opens the panel there.
					await showPanelCard(panel, ctx);
					return;
				}
				const choice = (option ? "" : args.trim()) || (terminal ? await chooseInTerminal(ctx) : await chooseInDialog(ctx));
				if (!choice) return;
				if (choice !== "none" && !listProfiles().includes(choice)) {
					ctx.ui.notify(`No profile named "${choice}".`, "error");
					return;
				}
				target = choice === "none" ? undefined : choice;
				await writeProfile(ctx.cwd, target, () => ctx.waitForIdle());
			} catch (error) {
				ctx.ui.notify(`Profile not changed: ${String(error)}`, "error");
				return;
			}
			const ui = ctx.ui; // The command context may be invalidated even if reload fails.
			// Match the session's main-model provider against the subagent profiles and apply the match.
			// A failure here must not undo the project profile switch.
			let subagent: string | undefined;
			const provider = ctx.model?.provider;
			if (provider) {
				try {
					subagent = await applyMatchingSubagentProfile(pi, ctx, provider);
					if (!subagent) ctx.ui.notify(`No usable subagent profile for provider '${provider}'; subagent choices unchanged.`, "info");
				} catch (error) {
					ctx.ui.notify(`Subagent profile not updated: ${error instanceof Error ? error.message : String(error)}`, "warning");
					subagent = undefined;
				}
			}
			ui.notify(`Profile: ${target ?? "none"}.${subagent ? ` Subagent: ${subagent}.` : ""} Reloading.`, "info");
			try {
				await ctx.reload(); // The new runtime publishes its own status in session_start.
			} catch (error) {
				ui.notify(`Profile ${target ?? "none"} is saved, but this session could not reload. Reopen it to apply the profile. ${String(error)}`, "error");
			}
		},
	});
}
