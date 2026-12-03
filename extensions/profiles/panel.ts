import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { groupResources, sortedBranches, type Node } from "./editor.js";
import { GROUPS, type Filters, type Resource } from "./storage.js";

// The Profiles panel in PiChamber: the terminal picker and editor as a page on
// the context rail. The page (panel.html) only draws and sends `/profile`
// commands; every change is made here, by the same storage calls the terminal
// uses.

export const PANEL_ID = "dotpi-profiles";
// PiChamber allows 256 KB per panel, page included.
const MAX_DATA_BYTES = 180_000;
const KIND = { skills: "Skill", tools: "Tool", prompts: "Prompt" };

export type Editable = { saved: Filters; revision: string | undefined; resources: Resource[] };
export type Notice = { text: string; tone: "info" | "error"; /** The profile a save just wrote. */ saved?: string };
type TreeNode = { l: string; n?: string; c: TreeNode[] } | { l: string; k: string; i: number };
type ProfileData = { name: string; rev: string; count: number; off: number[]; tree: TreeNode[] } | { name: string; error: string };
type Panel = { id: string; remove: true } | {
	id: string; title: string; badge: string | null; attention: "warning" | null; body: { html: string; data: unknown };
};
type Card = {
	id: string; title: string; component: "markdown"; props: { body: string };
	actions: { label: string; open: { panel: string } }[];
};
export type PanelHost = {
	panel?: (ctx: ExtensionContext, panel: Panel) => Promise<void>;
	card?: (ctx: ExtensionContext, card: Card) => Promise<void>;
};
export type PanelView = {
	trusted: boolean;
	/** The profile this session loaded. */
	loaded: string | undefined;
	/** The profile the project's settings name now; another session may have changed it. */
	project: string | undefined;
	profiles: string[];
	notice?: Notice;
};

let page: string | undefined;

/**
 * Names the rows a page was drawn from. The page sends it back with a save, so
 * a save made from an older list is refused instead of hiding the wrong rows.
 */
export function revisionOf({ revision, resources }: Editable) {
	const rows = resources.map(({ group, id }) => `${group}:${id}`);
	return createHash("sha256").update(JSON.stringify([revision ?? null, rows])).digest("hex").slice(0, 16);
}

function describe(name: string, editable: Editable): ProfileData {
	const { saved, resources } = editable;
	const index = new Map(resources.map((resource, i) => [resource, i]));
	const walk = (node: Node): TreeNode[] => [
		...sortedBranches(node).map((branch) => ({
			l: branch.parent.label, ...(branch.parent.note ? { n: branch.parent.note } : {}), c: walk(branch),
		})),
		...node.items.map((item) => ({ l: item.label, k: KIND[item.group], i: index.get(item)! })),
	];
	return {
		name,
		rev: revisionOf(editable),
		count: resources.length,
		off: resources.flatMap(({ group, id }, i) => saved[group].includes(id) ? [i] : []),
		tree: walk(groupResources(resources)),
	};
}

/** The page's selection: one hex digit per four rows, a set bit hides that row. */
export function filtersFromMask(resources: Resource[], mask: string): Filters {
	if (!/^[0-9a-f]+$/.test(mask) || mask.length !== Math.max(1, Math.ceil(resources.length / 4))) {
		throw new Error("The panel's selection does not match this profile. Open the profile again and retry.");
	}
	const filters: Filters = { skills: [], tools: [], prompts: [] };
	resources.forEach(({ group, id }, i) => {
		if (Number.parseInt(mask[i >> 2], 16) & (1 << (i & 3))) filters[group].push(id);
	});
	for (const group of GROUPS) filters[group].sort();
	return filters;
}

export async function publishPanel(
	host: PanelHost | undefined, ctx: ExtensionContext, view: PanelView, editable: (name: string) => Promise<Editable>,
) {
	if (typeof host?.panel !== "function") return;
	if (!view.trusted) {
		await host.panel(ctx, { id: PANEL_ID, remove: true });
		return;
	}
	let profiles: ProfileData[] = [];
	for (const name of view.profiles) {
		try {
			profiles.push(describe(name, await editable(name)));
		} catch (error) {
			profiles.push({ name, error: error instanceof Error ? error.message : String(error) });
		}
	}
	if (Buffer.byteLength(JSON.stringify(profiles)) > MAX_DATA_BYTES) {
		const error = "This project has too many resources to list here. Edit the profile with /profile in the Pi terminal.";
		profiles = view.profiles.map((name) => ({ name, error }));
	}
	page ??= readFileSync(new URL("./panel.html", import.meta.url), "utf8");
	await host.panel(ctx, {
		id: PANEL_ID,
		title: "Profiles",
		badge: view.loaded?.slice(0, 24) ?? null,
		attention: view.project === view.loaded ? null : "warning",
		body: { html: page, data: { active: view.loaded ?? null, project: view.project ?? null, profiles, ...(view.notice ? { notice: view.notice } : {}) } },
	});
}

/** A phone has no rail, so a card in the chat is its way into the panel. */
export async function showPanelCard(host: PanelHost, ctx: ExtensionContext) {
	await host.card?.(ctx, {
		id: PANEL_ID,
		title: "Profiles",
		component: "markdown",
		props: { body: "Create, rename and delete this project's profiles, and choose what each one hides." },
		actions: [{ label: "Open Profiles", open: { panel: PANEL_ID } }],
	});
}
