/**
 * Agent discovery and configuration
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR_NAME, getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";

const bundledAgentsDir = fileURLToPath(new URL("../../agents/", import.meta.url));

export type AgentScope = "user" | "project" | "both";

export interface AgentConfig {
	name: string;
	description: string;
	tools?: string[];
	model?: string;
	/** Explicit user preference applied before spawning; never inherited from parent thinking. */
	thinking?: string;
	references?: string[];
	systemPrompt: string;
	source: "user" | "project";
	filePath: string;
}

export interface AgentDiscoveryResult {
	agents: AgentConfig[];
	projectAgentsDir: string | null;
}

function loadAgentsFromDir(
	dir: string,
	source: AgentConfig["source"],
	disabledNames?: Set<string>,
	allowInstalledDefinition?: (canonicalPath: string) => boolean,
): AgentConfig[] {
	const agents: AgentConfig[] = [];

	if (!fs.existsSync(dir)) {
		return agents;
	}

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return agents;
	}

	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;

		let filePath = path.join(dir, entry.name);
		let content: string;
		try {
			if (allowInstalledDefinition) {
				filePath = fs.realpathSync.native(filePath);
				if (!allowInstalledDefinition(filePath)) continue;
			}
			content = fs.readFileSync(filePath, "utf-8");
		} catch {
			continue;
		}

		const { frontmatter, body } = parseFrontmatter<Record<string, string> & { references?: unknown; disabled?: unknown }>(content);

		if (frontmatter.disabled === true || frontmatter.disabled === "true") {
			if (typeof frontmatter.name === "string" && frontmatter.name) disabledNames?.add(frontmatter.name);
			continue;
		}

		// Shelved: keep video-maker's saved settings, but don't expose or spawn it in any scope.
		if (!frontmatter.name || !frontmatter.description || frontmatter.name === "video-maker") {
			continue;
		}

		const tools = frontmatter.tools
			?.split(",")
			.map((t: string) => t.trim())
			.filter(Boolean);

		const declaredReferences = frontmatter.references;
		const references = (Array.isArray(declaredReferences) ? declaredReferences : [declaredReferences])
			.filter((ref): ref is string => typeof ref === "string")
			.map((ref) => ref.trim())
			.filter(Boolean);

		agents.push({
			name: frontmatter.name,
			description: frontmatter.description,
			tools: tools && tools.length > 0 ? tools : undefined,
			model: frontmatter.model,
			references: references.length > 0 ? references : undefined,
			systemPrompt: body,
			source,
			filePath,
		});
	}

	return agents;
}

function isDirectory(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

function findNearestProjectAgentsDir(cwd: string): string | null {
	let currentDir = cwd;
	while (true) {
		const candidate = path.join(currentDir, CONFIG_DIR_NAME, "agents");
		if (isDirectory(candidate)) return candidate;

		const parentDir = path.dirname(currentDir);
		if (parentDir === currentDir) return null;
		currentDir = parentDir;
	}
}

/** With an installed-definition policy, admitted user/bundled definitions carry the canonical path read. */
export function discoverAgents(
	cwd: string,
	scope: AgentScope,
	allowInstalledDefinition?: (canonicalPath: string) => boolean,
): AgentDiscoveryResult {
	const projectAgentsDir = findNearestProjectAgentsDir(cwd);
	const agentMap = new Map<string, AgentConfig>();

	if (scope !== "project") {
		const disabledNames = new Set<string>();
		const userDir = path.join(getAgentDir(), "agents");
		for (const agent of loadAgentsFromDir(userDir, "user", disabledNames, allowInstalledDefinition)) agentMap.set(agent.name, agent);
		// Bundled agents are user-scoped defaults, including for profiles and model overrides.
		for (const agent of loadAgentsFromDir(bundledAgentsDir, "user", undefined, allowInstalledDefinition)) {
			if (!agentMap.has(agent.name) && !disabledNames.has(agent.name)) agentMap.set(agent.name, agent);
		}
	}
	if (scope !== "user" && projectAgentsDir) {
		for (const agent of loadAgentsFromDir(projectAgentsDir, "project")) agentMap.set(agent.name, agent);
	}

	return { agents: Array.from(agentMap.values()), projectAgentsDir };
}

export function formatAgentList(agents: AgentConfig[], maxItems: number): { text: string; remaining: number } {
	if (agents.length === 0) return { text: "none", remaining: 0 };
	const listed = agents.slice(0, maxItems);
	const remaining = agents.length - listed.length;
	return {
		text: listed.map((a) => `${a.name} (${a.source}): ${a.description}`).join("; "),
		remaining,
	};
}
