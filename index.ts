/**
 * om-to-mem-bridge — Pi extension that forwards finalized
 * pi-observational-memory compaction output into the pi-mem (claude-mem)
 * worker for cross-session memory.
 *
 * Design contract (see docs/plans/2026-05-08-001 for full plan):
 *
 *   - Read OM state from `session_compact`, NOT `session_before_compact`.
 *     `session_before_compact` may run in undefined order against OM and
 *     allows return values that would conflict with OM's compaction hook.
 *     `session_compact` fires after compaction completes, with finalized
 *     MemoryDetailsV4 visible on the session branch.
 *
 *   - Filter committed observations to high+critical relevance by default
 *     and export all reflections. Pending observations are intentionally
 *     skipped — only memory that survived OM's reflector/pruner is
 *     promoted to long-term storage.
 *
 *   - Provenance metadata (om_id, source_entry_ids, session_file, om_timestamp,
 *     relevance) ships in the worker payload even though today's pi-mem
 *     worker treats those as unknown fields. Worker-side persistence is U3.
 *
 *   - Fail open: if OM is not installed, the worker is unreachable, or the
 *     session file is missing, the bridge logs and continues. Compaction
 *     itself MUST NOT be blocked.
 *
 *   - Disabled by default. The bridge only acts when
 *     `om-to-mem-bridge.enabled` is true in Pi's settings.json.
 */

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { basename } from "node:path";

import { loadBridgeConfig, type BridgeConfig } from "./config.ts";
import {
	dedupeKey,
	formatExportPayload,
	selectExports,
	type ExportRecord,
	type OMMemoryState,
} from "./exporter.ts";

const PLATFORM_SOURCE = "om-bridge" as const;
const FETCH_TIMEOUT_MS = 10_000;

/**
 * Lazy import of pi-observational-memory's bridge export surface (U4)
 * with a fallback to the internal branch path for older installations.
 * Returning null means OM is not installed or both module shapes are
 * unavailable; the bridge degrades to a no-op rather than crashing the
 * host session.
 */
async function loadGetMemoryState(): Promise<((entries: unknown[]) => OMMemoryState) | null> {
	// Prefer the stable surface added in U4.
	try {
		const mod = (await import("pi-observational-memory/src/bridge.js")) as {
			getMemoryStateFromBranch?: (entries: unknown[]) => {
				observations: OMMemoryState["committedObs"];
				reflections: OMMemoryState["reflections"];
				pendingObservations: OMMemoryState["pendingObs"];
			};
		};
		if (typeof mod.getMemoryStateFromBranch === "function") {
			const fn = mod.getMemoryStateFromBranch;
			return (entries: unknown[]) => {
				const snap = fn(entries);
				return {
					committedObs: snap.observations,
					reflections: snap.reflections,
					pendingObs: snap.pendingObservations,
				};
			};
		}
	} catch {
		// fall through to legacy internal-path import
	}

	// Backwards-compat: pre-U4 OM versions only expose getMemoryState in
	// src/branch.js. Keep this fallback so the bridge works against older
	// installations.
	try {
		const mod = (await import("pi-observational-memory/src/branch.js")) as {
			getMemoryState?: (entries: unknown[]) => OMMemoryState;
		};
		if (typeof mod.getMemoryState === "function") return mod.getMemoryState;
		return null;
	} catch {
		return null;
	}
}

function deriveProject(cwd: string, override: string | null): string {
	if (override && override.length > 0) return override;
	if (process.env.PI_MEM_PROJECT) return process.env.PI_MEM_PROJECT;
	return `pi-${basename(cwd)}`;
}

/** HTTP fetch contract abstracted so tests can substitute a capturing stub. */
export type Fetcher = (url: string, init: RequestInit) => Promise<{ ok: boolean; status: number } | void>;

function defaultFetcher(url: string, init: RequestInit): Promise<Response> {
	return fetch(url, init);
}

function fireExport(
	cfg: BridgeConfig,
	payload: Record<string, unknown>,
	fetcher: Fetcher = defaultFetcher,
): void {
	// pi-mem (claude-mem) worker v12.1.0+ exposes a dedicated endpoint for
	// OM bridge submissions. The older /api/sessions/observations endpoint is
	// for tool-call observations and treats bridge payloads as missing
	// tool_name/cwd, returning a 200 with status="skipped, private" so the
	// bridge silently never persists. Always use the OM-specific endpoint.
	const url = `http://${cfg.workerHost}:${cfg.workerPort}/api/sessions/om-observations`;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

	void Promise.resolve(
		fetcher(url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
			signal: controller.signal,
		}),
	)
		.catch((err: unknown) => {
			const msg = err instanceof Error ? err.message : String(err);
			console.error(`[om-bridge] worker POST failed: ${msg}`);
		})
		.finally(() => clearTimeout(timer));
}

export interface CompactRunInputs {
	cfg: BridgeConfig;
	cwd: string;
	sessionFile: string | null;
	entries: unknown[];
	getMemoryState: ((entries: unknown[]) => OMMemoryState) | null;
	exported: Set<string>;
	fetcher?: Fetcher;
}

export interface CompactRunReport {
	skippedReason?: "disabled" | "no-entries" | "om-unavailable" | "memory-state-error";
	exportedCount: number;
	selectedRecords: ExportRecord[];
	payloads: Record<string, unknown>[];
}

/**
 * Runs the session_compact decision logic deterministically. Extracted so
 * unit tests can drive it without standing up an ExtensionAPI mock or
 * patching dynamic imports. Pure with respect to the supplied `exported` Set
 * and the supplied fetcher — mutates `exported` and invokes the fetcher
 * once per new record.
 */
export function runCompact(input: CompactRunInputs): CompactRunReport {
	const payloads: Record<string, unknown>[] = [];
	if (!input.cfg.enabled) {
		return { skippedReason: "disabled", exportedCount: 0, selectedRecords: [], payloads };
	}
	if (!Array.isArray(input.entries)) {
		return { skippedReason: "no-entries", exportedCount: 0, selectedRecords: [], payloads };
	}
	if (!input.getMemoryState) {
		return { skippedReason: "om-unavailable", exportedCount: 0, selectedRecords: [], payloads };
	}

	let state: OMMemoryState;
	try {
		state = input.getMemoryState(input.entries);
	} catch {
		return { skippedReason: "memory-state-error", exportedCount: 0, selectedRecords: [], payloads };
	}

	const records = selectExports(state, {
		highSignalRelevance: input.cfg.relevanceFilter,
		exportAllObservations: input.cfg.exportAllObservations,
		exportReflections: input.cfg.exportReflections,
	});

	const project = deriveProject(input.cwd, input.cfg.projectOverride);

	let count = 0;
	for (const rec of records) {
		const key = dedupeKey(rec);
		if (input.exported.has(key)) continue;
		input.exported.add(key);
		const payload = formatExportPayload(rec, {
			contentSessionId: null,
			project,
			sessionFile: input.sessionFile,
		});
		const payloadRecord = payload as unknown as Record<string, unknown>;
		payloads.push(payloadRecord);
		fireExport(input.cfg, payloadRecord, input.fetcher ?? defaultFetcher);
		count++;
	}

	return { exportedCount: count, selectedRecords: records, payloads };
}

export default function omToMemBridgeExtension(pi: ExtensionAPI): void {
	let cfg: BridgeConfig = loadBridgeConfig();
	let cwd: string = process.cwd();
	let sessionFile: string | null = null;
	const exported = new Set<string>();

	pi.on("session_start", (_event, ctx) => {
		cwd = ctx.cwd;
		cfg = loadBridgeConfig({ cwd });
		const sessionManager = (
			ctx as unknown as { sessionManager?: { getSessionFile?: () => string | null } }
		).sessionManager;
		sessionFile = sessionManager?.getSessionFile?.() ?? null;
		exported.clear();
		if (cfg.enabled) {
			console.log(
				`[om-bridge] enabled — forwarding to ${cfg.workerHost}:${cfg.workerPort} (relevance: ${[...cfg.relevanceFilter].sort().join("+")})`,
			);
		}
	});

	pi.on("session_compact", async (_event, ctx) => {
		const sessionManager = (
			ctx as unknown as {
				sessionManager?: {
					getBranch?: () => unknown[];
					getSessionFile?: () => string | null;
				};
			}
		).sessionManager;
		const entries = sessionManager?.getBranch?.() ?? [];
		if (sessionManager?.getSessionFile) sessionFile = sessionManager.getSessionFile() ?? sessionFile;

		const getMemoryState = await loadGetMemoryState();

		const report = runCompact({
			cfg,
			cwd,
			sessionFile,
			entries,
			getMemoryState,
			exported,
		});

		if (report.skippedReason === "om-unavailable") {
			console.error("[om-bridge] pi-observational-memory not available; skipping export.");
		} else if (report.skippedReason === "memory-state-error") {
			console.error("[om-bridge] getMemoryState failed; skipping export.");
		} else if (report.exportedCount > 0) {
			const obsCount = report.selectedRecords.filter((r) => r.kind === "observation").length;
			const reflCount = report.selectedRecords.filter((r) => r.kind === "reflection").length;
			console.log(
				`[om-bridge] forwarded ${report.exportedCount} record(s) (observations: ${obsCount}, reflections: ${reflCount})`,
			);
		}
	});

	pi.registerCommand?.("om-bridge-status", {
		description: "Show OM-to-pi-mem bridge configuration and runtime state",
		handler: async (_args: unknown, cmdCtx: { ui: { notify: (msg: string, level?: string) => void } }) => {
			const enabled = cfg.enabled ? "enabled" : "disabled";
			const filter = [...cfg.relevanceFilter].sort().join("+");
			cmdCtx.ui.notify(
				`om-bridge: ${enabled} | worker ${cfg.workerHost}:${cfg.workerPort} | filter ${filter} | exported ${exported.size} unique record(s) so far`,
				"info",
			);
		},
	});

	pi.on("session_shutdown", () => {
		exported.clear();
	});
}

// Internal helpers exposed for the runtime test harness; not part of any
// public API contract.
export const __internal = {
	deriveProject,
	loadGetMemoryState,
	PLATFORM_SOURCE,
	FETCH_TIMEOUT_MS,
};
