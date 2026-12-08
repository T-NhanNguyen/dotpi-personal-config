import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { getSupportedThinkingLevels, type Model, type Api } from "@earendil-works/pi-ai";
import { getAgentDir, withFileMutationQueue, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { discoverAgents, type AgentConfig } from "./agents.ts";
import { BUILTIN_PROFILES, PROFILE_ENTRY, createProfileMarker, readSessionProfile, resolveProfileModel, splitModelSpec, type ProfileDefinition, type ProfileMarker } from "./session-profiles.ts";

export interface Preference { model: string | null; thinking?: string }
type Preferences = Record<string, Preference>;
const own = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);
export const modelKey = (model: Model<Api>) => `${model.provider}/${model.id}`;
export function filterModels(models: Model<Api>[], query: string): Model<Api>[] {
	const words = query.toLowerCase().trim().split(/\s+/);
	return models.filter(model => words.every(word => `${modelKey(model)} ${model.name}`.toLowerCase().includes(word)));
}
export const preferencesPath = () => path.join(getAgentDir(), "subagent-models.json");

function normalizePreference(value: unknown): Preference {
	// Legacy values remain accepted; null explicitly uses child pi defaults.
	if (value === null || typeof value === "string") {
		if (typeof value === "string" && !value.trim()) throw new Error("Empty model preference");
		return { model: value };
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid model preference");
	const preference = value as Preference;
	if (preference.model !== null && (typeof preference.model !== "string" || !preference.model.trim())) {
		throw new Error("Invalid model preference");
	}
	if (preference.thinking !== undefined && (typeof preference.thinking !== "string" || !preference.thinking.trim() || preference.model === null)) {
		throw new Error("Explicit subagent thinking requires a fixed model and a nonempty level");
	}
	return { model: preference.model, ...(preference.thinking === undefined ? {} : { thinking: preference.thinking }) };
}

export function readPreferences(file = preferencesPath()): Preferences {
	let text: string;
	try { text = fs.readFileSync(file, "utf8"); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return Object.create(null);
		throw error;
	}
	try {
		const data = JSON.parse(text);
		if (!data || ![1, 2].includes(data.version) || !data.agents || typeof data.agents !== "object" || Array.isArray(data.agents)) {
			throw new Error("Invalid configuration structure");
		}
		const preferences: Preferences = Object.create(null);
		for (const [name, value] of Object.entries(data.agents)) preferences[name] = normalizePreference(value);
		return preferences;
	} catch (error) {
		throw new Error(`Invalid subagent configuration ${file}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

export function applyModelPreferences(
	agents: AgentConfig[],
	preferences = readPreferences(),
	models: Model<Api>[] = [],
	requestedNames?: ReadonlySet<string>,
): AgentConfig[] {
	return agents.map((agent) => {
		if (agent.source !== "user" || !own(preferences, agent.name)) return agent;
		const preference = preferences[agent.name];
		if (preference.thinking !== undefined && (!requestedNames || requestedNames.has(agent.name))) {
			const model = models.find((candidate) => modelKey(candidate) === preference.model);
			if (!model || !getSupportedThinkingLevels(model).some((level) => level === preference.thinking)) {
				throw new Error(`Subagent ${agent.name}: saved thinking '${preference.thinking}' is not supported by ${preference.model}. Run /subagent-model ${agent.name} to choose again. No automatic thinking escalation was applied.`);
			}
		}
		return { ...agent, model: preference.model ?? undefined, thinking: preference.thinking };
	});
}

// Shared by every spawn mode. Explicit CLI thinking overrides child defaults and model suffixes.
export function agentModelArgs(agent: AgentConfig): string[] {
	const args: string[] = [];
	if (agent.model) args.push("--model", agent.model);
	if (agent.thinking !== undefined) args.push("--thinking", agent.thinking);
	return args;
}

/** Atomically rewrite the raw settings file, preserving everything outside `agents`/`profiles`. */
async function writeRaw(file: string, raw: Record<string, any>): Promise<void> {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const temporary = `${file}.${randomUUID()}.tmp`;
	try {
		fs.writeFileSync(temporary, `${JSON.stringify({ ...raw, version: 2 }, null, 2)}\n`, { mode: 0o600 });
		fs.renameSync(temporary, file);
	} finally {
		fs.rmSync(temporary, { force: true });
	}
}

export async function savePreference(name: string, value: Preference | string | null | undefined, file = preferencesPath()): Promise<void> {
	await withFileMutationQueue(file, async () => {
		const preferences = readPreferences(file);
		if (value === undefined) delete preferences[name];
		else preferences[name] = normalizePreference(value);
		const config = readProfileDefinitions(file);
		await writeRaw(file, { ...config.raw, agents: preferences });
	});
}

/** User-defined profiles only. Built-ins live in source and are never written here. */
export function userProfileNames(file = preferencesPath()): string[] {
	return Object.keys(readProfileDefinitions(file).raw.profiles ?? {});
}

function validDefinition(definition: unknown) {
	return (typeof definition === "string" && definition.trim().length > 0) ||
		(typeof definition === "object" && definition !== null && !Array.isArray(definition) && Object.keys(definition).length > 0 &&
			Object.values(definition as Record<string, unknown>).every((v) => typeof v === "string" && v.trim().length > 0));
}

function mutateProfiles(file: string, apply: (config: ReturnType<typeof readProfileDefinitions>) => void): Promise<void> {
	return withFileMutationQueue(file, async () => {
		readPreferences(file); // Reject invalid agent settings before any write.
		const config = readProfileDefinitions(file);
		apply(config);
		const { raw } = config;
		await writeRaw(file, { agents: {}, ...raw });
	});
}

function validateNewProfileName(name: string) {
	if (["clear", "list", "ls", "--config"].includes(name)) throw new Error(`Profile name "${name}" is reserved.`);
	if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(name)) throw new Error(`Invalid profile name "${name}". Use 1–40 lowercase letters, digits or dashes, starting with a letter or digit.`);
}

export function defineProfile(name: string, definition: ProfileDefinition, operation: "create" | "edit", file = preferencesPath()): Promise<void> {
	if (operation === "create") validateNewProfileName(name);
	if (!validDefinition(definition)) throw new Error(`Profile "${name}" must be provider/model-id or a map of agent names to provider/model-id[:thinking].`);
	return mutateProfiles(file, ({ raw, profiles }) => {
		if (operation === "create") assertUnusedProfileName(name, profiles);
		if (operation === "edit" && !own(raw.profiles ?? {}, name)) throw new Error(`No user profile named "${name}".`);
		raw.profiles = { ...raw.profiles, [name]: definition };
	});
}

function assertUnusedProfileName(name: string, profiles: Record<string, ProfileDefinition>): void {
	if (own(profiles, name)) throw new Error(`Profile name "${name}" is already in use.`);
}

/** Copy a stored definition under a new user profile name without activating it. */
export function copyProfile(source: string, name: string, file = preferencesPath()): Promise<void> {
	validateNewProfileName(name);
	return mutateProfiles(file, ({ raw, profiles }) => {
		if (!own(profiles, source)) throw new Error(`No profile named "${source}".`);
		assertUnusedProfileName(name, profiles);
		raw.profiles = { ...raw.profiles, [name]: profiles[source] };
	});
}

export function deleteProfile(name: string, file = preferencesPath()): Promise<void> {
	return mutateProfiles(file, ({ raw }) => {
		const profiles = { ...(raw.profiles ?? {}) };
		if (!own(profiles, name)) throw new Error(`No user profile named "${name}".`);
		delete profiles[name];
		raw.profiles = Object.keys(profiles).length ? profiles : undefined;
		if (raw.defaultProfile === name) delete raw.defaultProfile;
	});
}

export function renameProfile(name: string, next: string, file = preferencesPath()): Promise<void> {
	validateNewProfileName(next);
	return mutateProfiles(file, ({ raw, profiles }) => {
		const userProfiles = { ...raw.profiles };
		if (!own(userProfiles, name)) throw new Error(`No user profile named "${name}".`);
		if (next === name) return;
		assertUnusedProfileName(next, profiles);
		userProfiles[next] = userProfiles[name];
		delete userProfiles[name];
		raw.profiles = userProfiles;
		if (raw.defaultProfile === name) raw.defaultProfile = next;
	});
}

export function readProfileDefinitions(file = preferencesPath()) {
	let raw: Record<string, any> = {};
	try { raw = JSON.parse(fs.readFileSync(file, "utf8")); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid subagent configuration structure");
	const profiles = { ...BUILTIN_PROFILES };
	if (raw.profiles !== undefined) {
		if (!raw.profiles || typeof raw.profiles !== "object" || Array.isArray(raw.profiles)) throw new Error("Invalid profile definitions");
		for (const [name, value] of Object.entries(raw.profiles)) {
			if (!validDefinition(value)) throw new Error(`Profile ${name} must name a provider/model-id, or map agent names to provider/model-id[:thinking]`);
			Object.defineProperty(profiles, name, { value, enumerable: true, configurable: true });
		}
	}
	if (raw.defaultProfile !== undefined && (typeof raw.defaultProfile !== "string" || !Object.hasOwn(profiles, raw.defaultProfile))) {
		throw new Error("defaultProfile must name an existing profile");
	}
	return { raw, profiles, defaultProfile: raw.defaultProfile as string | undefined };
}

function profileBase(agents: AgentConfig[], preferences = readPreferences()): AgentConfig[] {
	// Inheritance uses saved settings and definitions, not an outgoing profile.
	// The destination model validates the inherited level, not the old model.
	return applyModelPreferences(agents, preferences, [], new Set());
}

/** Apply the first usable preset from the selected provider, without partial session writes. */
export async function applyMatchingSubagentProfile(pi: ExtensionAPI, ctx: ExtensionContext, provider: string): Promise<string | undefined> {
	const { profiles } = readProfileDefinitions();
	await ctx.modelRegistry.refresh();
	const agents = discoverAgents(ctx.cwd, "user").agents;
	if (!agents.length) return;
	const all = ctx.modelRegistry.getAll();
	const available = ctx.modelRegistry.getAvailable();
	const base = profileBase(agents);
	for (const [name, definition] of Object.entries(profiles)) {
		const specs = typeof definition === "string" ? [definition] : Object.values(definition);
		let marker: ProfileMarker;
		try {
			if (!specs.every(spec => resolveProfileModel(splitModelSpec(spec, all).target, all).provider === provider)) continue;
			marker = createProfileMarker(name, definition, base, available, all);
			const assignments = Object.values(marker.assignments);
			if (!assignments.length || !assignments.every(({ model }) => model.startsWith(`${provider}/`))) continue;
		} catch { continue; } // This preset cannot run here; try the next one.
		pi.appendEntry(PROFILE_ENTRY, marker);
		return name;
	}
}

async function resolveSessionProfile(ctx: ExtensionContext, name: string, definition: ProfileDefinition): Promise<ProfileMarker> {
	await ctx.modelRegistry.refresh();
	const agents = discoverAgents(ctx.cwd, "user").agents;
	if (!agents.length) throw new Error("No user agents found. Nothing changed.");
	return createProfileMarker(name, definition, profileBase(agents), ctx.modelRegistry.getAvailable(), ctx.modelRegistry.getAll());
}

/** Validate edits to the explicit session selection before saving, then refresh only that session's snapshot. */
export async function saveProfileEdit(pi: ExtensionAPI, ctx: ExtensionContext, name: string, definition: ProfileDefinition): Promise<void> {
	const marker = readSessionProfile(ctx)?.profile === name ? await resolveSessionProfile(ctx, name, definition) : undefined;
	await defineProfile(name, definition, "edit");
	if (marker) pi.appendEntry(PROFILE_ENTRY, marker);
}

/** Apply a session-only subagent profile and return the notice text. Throws on any failure. */
export async function applySubagentProfile(pi: ExtensionAPI, ctx: ExtensionContext, name: string): Promise<string> {
	const config = readProfileDefinitions();
	if (!Object.hasOwn(config.profiles, name)) throw new Error(`Unknown profile '${name}'. Use /subagent-profile to list profiles.`);
	const marker = await resolveSessionProfile(ctx, name, config.profiles[name]);
	pi.appendEntry(PROFILE_ENTRY, marker);
	return `Session profile: ${name}. Global choices unchanged. Applies to future user-agent runs only.\n${Object.entries(marker.assignments).map(([agent, p]) => `${agent}: ${p.model} | thinking: ${p.thinking ?? "child defaults"}`).join("\n")}\nProject agents and already-running children are unchanged.`;
}

/** Renders a string profile as-is and a per-agent map as a compact summary. */
export function describeProfileDefinition(definition: ProfileDefinition): string {
	if (typeof definition === "string") return definition;
	const models = [...new Set(Object.values(definition))].sort();
	return `${Object.keys(definition).length} agents → ${models.join(", ")}`;
}

/** Shared by the inspector and every spawn mode. Session assignments override, never rewrite, disk preferences. */
export function effectivePreferences(ctx: ExtensionContext, agents: AgentConfig[]): { preferences: Preferences; profile?: string; session: boolean; profileAgents?: ReadonlySet<string> } {
	const preferences = readPreferences();
	const marker = readSessionProfile(ctx);
	if (marker) return { preferences: Object.assign(preferences, marker.assignments), profile: marker.profile!, session: true, profileAgents: new Set(Object.keys(marker.assignments)) };
	const config = readProfileDefinitions();
	if (config.defaultProfile) {
		const base = profileBase(agents, preferences);
		const snapshot = createProfileMarker(config.defaultProfile, config.profiles[config.defaultProfile], base, ctx.modelRegistry.getAll());
		return { preferences: Object.assign(preferences, snapshot.assignments), profile: config.defaultProfile, session: false, profileAgents: new Set(Object.keys(snapshot.assignments)) };
	}
	return { preferences, session: false };
}

function describeAgent(agent: AgentConfig, preferences: Preferences): string {
	const preference = own(preferences, agent.name) ? preferences[agent.name] : undefined;
	return `${agent.name} — ${preference ? preference.model ?? "Pi default" : agent.model ?? "Pi default"} | thinking: ${preference?.thinking ?? "child defaults"}`;
}

export function registerModelPicker(pi: ExtensionAPI): void {
	const output = (ctx: ExtensionContext, text: string, error = false) => {
		if (ctx.hasUI) ctx.ui.notify(text, error ? "error" : "info");
		else process.stderr.write(text + "\n");
	};
	const profileCommand = async (args: string, ctx: ExtensionContext) => {
		try {
			const name = args.trim();
			if (name === "--config") {
				if (!ctx.hasUI) throw new Error("--config needs an interactive UI.");
				const { openProfileConfig } = await import("./profile-editor.js");
				await openProfileConfig(pi, ctx as ExtensionCommandContext);
				return;
			}
			if (name === "clear") {
				const marker: ProfileMarker = { version: 1, profile: null, assignments: {} };
				pi.appendEntry(PROFILE_ENTRY, marker);
				output(ctx, "Session profile cleared. Future runs use configured defaults. Global choices unchanged.");
				return;
			}
			const config = readProfileDefinitions();
			if (!name || name === "list" || name === "ls") {
				const active = readSessionProfile(ctx)?.profile ?? config.defaultProfile ?? "none (agent defaults)";
				output(ctx, `Current profile: ${active}\n${Object.entries(config.profiles).map(([n, definition]) => `${n}: ${describeProfileDefinition(definition)}`).join("\n")}\nUsage: /subagent-profile <name> | clear | --config`);
				return;
			}
			output(ctx, await applySubagentProfile(pi, ctx, name));
		} catch (error) { output(ctx, `Subagent profile: ${error instanceof Error ? error.message : String(error)}`, true); }
	};
	pi.registerCommand("subagent-profile", { description: "Choose a session-only subagent profile, or clear it", handler: profileCommand });
	pi.registerCommand("subagent-model", {
		description: "Set user subagent models/thinking: [agent], list, or set <agent> <model>[:thinking]",
		handler: async (args, ctx) => {
			const output = (text: string) => {
				if (ctx.hasUI) ctx.ui.notify(text, "info");
				else process.stderr.write(text + "\n");
			};
			const usage = "Usage: /subagent-model [agent] | list (ls) | set <agent> <model>[:thinking]. Overrides apply only to future user subagent runs; main session unchanged.";
			const words = args.trim().split(/\s+/).filter(Boolean);
			try {
				const agents = discoverAgents(ctx.cwd, "user").agents.sort((a, b) => a.name.localeCompare(b.name));
				const effective = effectivePreferences(ctx, agents);
				const preferences = effective.preferences;
				const activeNotice = effective.profile ? (effective.session
					? ` Session profile '${effective.profile}' still takes precedence; /subagent-profile clear returns to configured defaults.`
					: ` Default profile '${effective.profile}' still applies when no session profile is selected.`) : "";
				const list = () => output(agents.length ? agents.map((agent) => {
					const saved = own(preferences, agent.name);
					const preference = saved ? preferences[agent.name] : undefined;
					const model = preference ? preference.model ?? "Pi default" : agent.model ?? "Pi default";
					const thinking = preference ? preference.thinking ?? "child defaults" : agent.thinking ?? "child defaults";
					return `${agent.name} — ${model} | thinking: ${thinking} | source: ${effective.profile && effective.profileAgents?.has(agent.name) ? `${effective.session ? "session" : "default"} profile (${effective.profile})` : saved ? "saved override" : "definition/default (default)"}`;
				}).join("\n") : "No user subagents found in the agents directory.");
				if ((words[0] === "list" || words[0] === "ls") && words.length === 1) {
					list();
					return;
				}
				if (words[0] === "set") {
					if (words.length !== 3) { output(usage); return; }
					const [, name, requested] = words;
					if (!agents.some((agent) => agent.name === name)) {
						output(`Unknown user subagent: ${name}\n${usage}`);
						return;
					}
					let models: Model<Api>[] | undefined;
					try {
						if (ctx.modelRegistry) {
							await ctx.modelRegistry.refresh();
							models = ctx.modelRegistry.getAvailable();
						}
					} catch (error) {
						if (ctx.hasUI) throw error;
						// Headless clients may have no usable registry. Preserve the literal model ID.
					}
					let preference: Preference = { model: requested };
					if (!/^[^\s\x00-\x1f\x7f]+$/.test(requested) || requested.startsWith(":") || requested.endsWith(":")) {
						throw new Error(`Invalid model: ${requested}`);
					}
					if (models !== undefined) {
						const find = (id: string) => models.find((model) => modelKey(model) === id) ?? models.find((model) => model.id === id);
						// A literal ID (including any colon) always wins over a thinking suffix.
						const exact = find(requested);
						if (exact) preference = { model: modelKey(exact) };
						else {
							const colon = requested.lastIndexOf(":");
							const model = colon > 0 ? find(requested.slice(0, colon)) : undefined;
							const thinking = requested.slice(colon + 1);
							if (!model || !getSupportedThinkingLevels(model).some((level) => level === thinking)) {
								throw new Error(`Unknown available model or unsupported thinking level: ${requested}`);
							}
							preference = { model: modelKey(model), thinking };
						}
					}
					await savePreference(name, preference);
					output(`${name}: ${preference.model} | thinking: ${preference.thinking ?? "child defaults"}.${models === undefined ? " Model was not registry-validated; any colon suffix was preserved as part of the model ID." : ""} Applies to future subagent runs; main session unchanged.${activeNotice}`);
					return;
				}
				let name = args.trim();
				if (name && !agents.some((agent) => agent.name === name)) {
					output(usage);
					return;
				}
				if (!ctx.hasUI) {
					output(usage);
					list();
					return;
				}
				if (!agents.length) {
					ctx.ui.notify("No user subagents found in the agents directory.", "warning");
					return;
				}
				if (!name) {
					const labels = agents.map((agent) => describeAgent(agent, preferences));
					const selection = await ctx.ui.select("Subagent model / thinking: choose agent", labels);
					if (selection === undefined) return;
					const index = labels.indexOf(selection);
					if (index < 0) return;
					name = agents[index].name;
				}
				const agent = agents.find((candidate) => candidate.name === name);
				if (!agent) {
					ctx.ui.notify(`Unknown user subagent: ${name}`, "error");
					return;
				}
				// Like /model, notice edited models.json before constructing choices.
				await ctx.modelRegistry.refresh();
				const models = ctx.modelRegistry.getAvailable();
				const defaults = "Use pi default (child settings; thinking may be high)";
				const reset = "Use agent definition (remove model and thinking override)";
				const search = "Search models…";
				let query = "";
				let preference: Preference | undefined;
				while (true) {
					const filtered = filterModels(models, query);
					const keys = [...new Set(filtered.map(modelKey))].sort();
					const selected = await ctx.ui.select(`${describeAgent(agent, preferences)}${query ? ` — filter: ${query}` : ""}`, [search, defaults, reset, ...keys]);
					if (selected === undefined) return;
					if (selected === search) {
						const input = await ctx.ui.input("Filter by provider, model ID or name (blank shows all)", query);
						if (input === undefined) return;
						query = input.trim();
						if (!filterModels(models, query).length) {
							ctx.ui.notify("No matching models. Choose Search models to revise the filter.", "info");
						}
						continue;
					}
					if (selected === defaults) { preference = { model: null }; break; }
					if (selected === reset) break;
					const model = filtered.find((candidate) => modelKey(candidate) === selected);
					if (!model) return;
					const levels = getSupportedThinkingLevels(model);
					const childDefault = "Use child thinking defaults (may be high)";
					const thinking = await ctx.ui.select(`${name}: thinking for ${selected} (independent of main session)`, [...levels, childDefault]);
					if (thinking === undefined) return;
					if (thinking !== childDefault && !levels.some((level) => level === thinking)) return;
					preference = { model: selected, ...(thinking === childDefault ? {} : { thinking }) };
					break;
				}
				// Model and thinking are committed together only after all dialogs finish.
				await savePreference(name, preference);
				const summary = preference ? `${preference.model ?? "Pi default"} | thinking: ${preference.thinking ?? "child defaults"}` : "agent definition | thinking: child defaults";
				ctx.ui.notify(`${name}: ${summary}. Applies to future subagent runs; main session unchanged.${activeNotice}`, "info");
			} catch (error) {
				const message = `Subagent model picker: ${error instanceof Error ? error.message : String(error)}`;
				if (ctx.hasUI) ctx.ui.notify(message, "error");
				else output(message);
			}
		},
	});
}
