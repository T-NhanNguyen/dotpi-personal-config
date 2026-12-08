import { getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { filterModels, modelKey } from "./model-picker.js";
import { formatProfileModelSpec, splitModelSpec } from "./session-profiles.js";

const MANUAL = "Enter model ID manually…";
const SEARCH = "Search models…";
const REFRESH = "Refresh from OMLX server…";
const INHERIT = "Use agent's saved or definition thinking";
const DEFAULT = "Use child thinking defaults";

/** OMLX uses the OpenAI model listing endpoint; it does not publish Pi thinking metadata. */
export async function fetchOmlxModelIds(ctx: ExtensionContext, model?: Model<Api>): Promise<string[]> {
	if (model && model.provider !== "omlx") throw new Error("Select an OMLX model first.");
	const registry = ctx.modelRegistry;
	const provider = registry.getProvider?.("omlx");
	const auth = model ? await registry.getApiKeyAndHeaders(model) : (await registry.getProviderAuth?.("omlx"))?.auth;
	if (auth && "ok" in auth && !auth.ok) throw new Error("Pi could not resolve authentication for OMLX.");
	const baseUrl = auth?.baseUrl ?? model?.baseUrl ?? provider?.baseUrl;
	if (!baseUrl) throw new Error("Configure an OMLX base URL in Pi first.");
	const url = new URL(baseUrl);
	if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
		throw new Error("OMLX needs an HTTP(S) base URL without embedded credentials.");
	}
	url.pathname = `${url.pathname.replace(/\/+$/, "")}/models`;
	const headers = new Headers({ ...provider?.headers, ...model?.headers, ...auth?.headers });
	if (auth?.apiKey && !headers.has("Authorization")) headers.set("Authorization", `Bearer ${auth.apiKey}`);
	let response: Response;
	try {
		response = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(5000) });
	} catch {
		throw new Error("Could not reach the OMLX model endpoint. Check that the server is running.");
	}
	if (!response.ok) throw new Error(`OMLX model endpoint returned HTTP ${response.status}.`);
	const payload = await response.json().catch(() => undefined) as { data?: unknown } | undefined;
	if (!Array.isArray(payload?.data)) throw new Error("OMLX did not return an OpenAI model list.");
	const ids = payload.data.flatMap((entry: unknown) => {
		const id = entry && typeof entry === "object" && "id" in entry ? entry.id : undefined;
		return typeof id === "string" && /^[^\s\x00-\x1f\x7f]+$/.test(id) ? [id] : [];
	});
	return [...new Set(ids)].sort();
}

export async function pickProfileModel(ctx: ExtensionContext, title: string, current: string, perAgent = false): Promise<string | undefined> {
	const registry = ctx.modelRegistry;
	try { await registry.refresh(); }
	catch { ctx.ui.notify("Could not refresh Pi's model registry. Cached models and manual entry are still available.", "warning"); }
	let available = registry.getAvailable();
	const omlxProvider = registry.getProvider?.("omlx");
	const providers = [...new Set([...registry.getAll().map(model => model.provider), ...(omlxProvider?.baseUrl ? ["omlx"] : [])])].sort();
	const currentProvider = providers.find(provider => current.startsWith(`${provider}/`));
	if (currentProvider) {
		providers.splice(providers.indexOf(currentProvider), 1);
		providers.unshift(currentProvider);
	}
	const manual = async () => {
		for (;;) {
			const spec = (await ctx.ui.input(`${title}: provider/model-id${perAgent ? "[:level|:inherit|:default]" : ""}`, current))?.trim();
			if (!spec) return;
			const { target, suffix } = perAgent ? splitModelSpec(spec, registry.getAll()) : { target: spec, suffix: undefined };
			const exact = available.find(model => modelKey(model) === target);
			const bare = available.filter(model => model.id === target);
			const model = exact ?? (bare.length === 1 ? bare[0] : undefined);
			if (!model) {
				ctx.ui.notify(`${target} is not uniquely available in Pi. Register or enable it before saving.`, "warning");
				continue;
			}
			if (suffix !== undefined && suffix !== "inherit" && suffix !== "default" && !getSupportedThinkingLevels(model).some(level => level === suffix)) {
				ctx.ui.notify(`${modelKey(model)} does not support thinking '${suffix}'.`, "warning");
				continue;
			}
			return formatProfileModelSpec(modelKey(model), suffix, registry.getAll());
		}
	};
	const provider = await ctx.ui.select(`${title}: choose provider`, [...providers, MANUAL]);
	if (provider === undefined) return;
	if (provider === MANUAL) return manual();
	const omlxModels = provider === "omlx" ? registry.getAll().filter(model => model.provider === provider) : [];
	const endpointModel = omlxModels.find(model => modelKey(model) === current)
		?? omlxModels.find(model => current.startsWith(`${modelKey(model)}:`)) ?? omlxModels[0];
	const canRefresh = provider === "omlx" && Boolean(endpointModel || omlxProvider?.baseUrl);
	let discovered: string[] = [];
	let query = "";
	for (;;) {
		const models = filterModels(available.filter(model => model.provider === provider), query);
		const choices = new Map(models.map(model => [modelKey(model), model]));
		const unavailable = discovered.filter(id => !available.some(model => model.provider === provider && model.id === id)
			&& query.toLowerCase().split(/\s+/).every(word => `${provider}/${id}`.toLowerCase().includes(word)))
			.map(id => `${provider}/${id} (not available in Pi)`);
		const selected = await ctx.ui.select(`${title}: ${provider}${query ? ` — filter: ${query}` : ""}`,
			[...(canRefresh ? [REFRESH] : []), SEARCH, ...[...choices.keys()].sort(), ...unavailable, MANUAL]);
		if (selected === undefined) return;
		if (selected === MANUAL) return manual();
		if (selected === SEARCH) {
			const next = await ctx.ui.input("Filter by model ID or name (blank shows all)", query);
			if (next !== undefined) query = next.trim();
			continue;
		}
		if (selected === REFRESH && canRefresh) {
			try {
				discovered = await fetchOmlxModelIds(ctx, endpointModel);
				await registry.refresh();
				available = registry.getAvailable();
				ctx.ui.notify(`OMLX reported ${discovered.length} model(s).`, "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : "Could not refresh OMLX models.", "warning");
			}
			continue;
		}
		const model = choices.get(selected);
		if (!model) {
			ctx.ui.notify("This model is not available in Pi. Add it to the OMLX provider in models.json (or enable it in your Pi provider configuration), then refresh.", "warning");
			continue;
		}
		if (!perAgent) return modelKey(model); // Single-model profiles inherit each agent's base thinking.
		const spec = await pickProfileThinking(ctx, model);
		if (spec !== undefined) return spec;
	}
}

export async function pickProfileThinking(ctx: ExtensionContext, model: Model<Api>, target = modelKey(model)): Promise<string | undefined> {
	const levels = getSupportedThinkingLevels(model);
	const thinking = await ctx.ui.select(`${target}: thinking`, [INHERIT, DEFAULT, ...levels]);
	if (thinking === undefined) return;
	const suffix = thinking === DEFAULT ? "default" : thinking === INHERIT ? "inherit" : levels.find(level => level === thinking);
	if (suffix === undefined) return;
	return formatProfileModelSpec(target, suffix, ctx.modelRegistry.getAll());
}
