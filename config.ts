/**
 * Configuration loader for the OM-to-pi-mem bridge extension.
 *
 * Reads from Pi's standard settings.json files under the
 * `om-to-mem-bridge` namespace. Defaults are conservative — the bridge is
 * opt-in (`enabled: false`) so installing the extension cannot start
 * forwarding observational-memory output to a worker without the user
 * explicitly turning it on.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { Relevance } from "./exporter.ts";

const SETTINGS_KEY = "om-to-mem-bridge";

const ALL_RELEVANCE: ReadonlySet<Relevance> = new Set<Relevance>([
	"low",
	"medium",
	"high",
	"critical",
]);

export interface BridgeConfig {
	enabled: boolean;
	workerHost: string;
	workerPort: number;
	relevanceFilter: ReadonlySet<Relevance>;
	exportAllObservations: boolean;
	exportReflections: boolean;
	/** Override for the pi-mem project name. When unset, the bridge derives it from cwd. */
	projectOverride: string | null;
}

export const DEFAULTS: BridgeConfig = {
	enabled: false,
	workerHost: "127.0.0.1",
	workerPort: 37777,
	relevanceFilter: new Set<Relevance>(["high", "critical"]),
	exportAllObservations: false,
	exportReflections: true,
	projectOverride: null,
};

function defaultAgentDir(env: NodeJS.ProcessEnv): string {
	const envDir = env.PI_CODING_AGENT_DIR;
	if (envDir && envDir.length > 0) {
		if (envDir === "~") return homedir();
		if (envDir.startsWith("~/")) return homedir() + envDir.slice(1);
		return envDir;
	}
	return join(homedir(), ".pi", "agent");
}

function normalize(raw: Record<string, unknown>): Partial<BridgeConfig> {
	const out: Partial<BridgeConfig> = {};
	if (typeof raw.enabled === "boolean") out.enabled = raw.enabled;
	if (typeof raw.workerHost === "string" && raw.workerHost.length > 0) out.workerHost = raw.workerHost;
	if (typeof raw.workerPort === "number" && Number.isFinite(raw.workerPort)) out.workerPort = raw.workerPort;
	if (typeof raw.exportAllObservations === "boolean") out.exportAllObservations = raw.exportAllObservations;
	if (typeof raw.exportReflections === "boolean") out.exportReflections = raw.exportReflections;
	if (typeof raw.projectOverride === "string" && raw.projectOverride.length > 0) {
		out.projectOverride = raw.projectOverride;
	}
	if (Array.isArray(raw.relevanceFilter)) {
		const filtered = (raw.relevanceFilter as unknown[]).filter(
			(v): v is Relevance => typeof v === "string" && ALL_RELEVANCE.has(v as Relevance),
		);
		if (filtered.length > 0) out.relevanceFilter = new Set(filtered);
	}
	return out;
}

function readNamespaced(path: string): Partial<BridgeConfig> {
	if (!existsSync(path)) return {};
	try {
		const raw = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
		const nested = raw[SETTINGS_KEY];
		if (nested && typeof nested === "object" && !Array.isArray(nested)) {
			return normalize(nested as Record<string, unknown>);
		}
		return {};
	} catch {
		return {};
	}
}

/** Coerces env overrides for pi-mem worker host/port. */
function envOverrides(env: NodeJS.ProcessEnv): Partial<BridgeConfig> {
	const out: Partial<BridgeConfig> = {};
	if (typeof env.CLAUDE_MEM_HOST === "string" && env.CLAUDE_MEM_HOST.length > 0) {
		out.workerHost = env.CLAUDE_MEM_HOST;
	}
	if (env.CLAUDE_MEM_PORT) {
		const n = Number.parseInt(env.CLAUDE_MEM_PORT, 10);
		if (Number.isFinite(n)) out.workerPort = n;
	}
	return out;
}

export interface LoadBridgeConfigOptions {
	cwd?: string;
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
}

export function loadBridgeConfig(opts: LoadBridgeConfigOptions = {}): BridgeConfig {
	const env = opts.env ?? process.env;
	const cwd = opts.cwd ?? process.cwd();
	const agentDir = opts.agentDir ?? defaultAgentDir(env);
	const globalPath = join(agentDir, "settings.json");
	const projectPath = join(cwd, ".pi", "settings.json");

	return {
		...DEFAULTS,
		...readNamespaced(globalPath),
		...readNamespaced(projectPath),
		...envOverrides(env),
	};
}
