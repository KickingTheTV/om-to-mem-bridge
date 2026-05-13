/**
 * Pure logic for the OM-to-pi-mem bridge.
 *
 * This module deliberately re-declares small structural types that mirror
 * pi-observational-memory's public types (ObservationRecord,
 * ReflectionRecord, MemoryState) so unit tests can run without installing
 * pi-observational-memory and without taking a hard runtime import on it.
 * The bridge entry point dynamically imports OM's `getMemoryState` at
 * runtime — the structural shapes here are guaranteed to remain compatible
 * with OM as long as the version-4 memory shape continues to be supported.
 *
 * If OM publishes a stable export surface in the future (planned U4), the
 * dynamic-import fallback in index.ts can be replaced with a direct named
 * import without changing this module.
 */

export type Relevance = "low" | "medium" | "high" | "critical";

/** Subset of pi-observational-memory's ObservationRecord we rely on. */
export interface OMObservation {
	id: string;
	content: string;
	timestamp: string;
	relevance: Relevance;
	sourceEntryIds?: string[];
}

/** Structural mirror of pi-observational-memory's ReflectionRecord. */
export interface OMReflectionRecord {
	id?: string;
	content: string;
	supportingObservationIds?: string[];
	legacy?: boolean;
}

/**
 * Reflections in OM may either be legacy plain strings or full records.
 * We accept both.
 */
export type OMReflection = string | OMReflectionRecord;

export interface OMMemoryState {
	reflections: OMReflection[];
	committedObs: OMObservation[];
	pendingObs: OMObservation[];
}

export interface ExportRecord {
	kind: "observation" | "reflection";
	/**
	 * 12-char hex OM id when available. Legacy plain-string reflections do not
	 * carry an id; the bridge falls back to a content-keyed dedupe in that
	 * case (see `dedupeKey`).
	 */
	id?: string;
	content: string;
	relevance?: Relevance;
	timestamp?: string;
	sourceEntryIds?: string[];
}

export interface SelectExportsOptions {
	/** Relevance levels considered "high signal" for export. */
	highSignalRelevance?: ReadonlySet<Relevance>;
	/** When true, exports every committed observation regardless of relevance. */
	exportAllObservations?: boolean;
	/** When false, reflections are not exported. Defaults to true. */
	exportReflections?: boolean;
}

export const DEFAULT_HIGH_SIGNAL_RELEVANCE: ReadonlySet<Relevance> = new Set<Relevance>([
	"high",
	"critical",
]);

/**
 * Decide which OM records to export to pi-mem based on relevance and reflection
 * configuration. Pending observations are intentionally excluded — only
 * committed observations (folded into the most recent compaction's
 * MemoryDetailsV4) survive into pi-mem long-term storage so we don't promote
 * mid-flight observations that may still be pruned.
 */
export function selectExports(
	state: OMMemoryState,
	opts: SelectExportsOptions = {},
): ExportRecord[] {
	const high = opts.highSignalRelevance ?? DEFAULT_HIGH_SIGNAL_RELEVANCE;
	const exportAll = opts.exportAllObservations === true;
	const includeReflections = opts.exportReflections !== false;

	const records: ExportRecord[] = [];

	for (const obs of state.committedObs) {
		if (!exportAll && !high.has(obs.relevance)) continue;
		records.push({
			kind: "observation",
			id: obs.id,
			content: obs.content,
			relevance: obs.relevance,
			timestamp: obs.timestamp,
			sourceEntryIds: obs.sourceEntryIds,
		});
	}

	if (includeReflections) {
		for (const reflection of state.reflections) {
			if (typeof reflection === "string") {
				if (reflection.trim().length === 0) continue;
				records.push({
					kind: "reflection",
					content: reflection,
				});
			} else {
				if (!reflection || reflection.content.trim().length === 0) continue;
				records.push({
					kind: "reflection",
					id: reflection.id,
					content: reflection.content,
				});
			}
		}
	}

	return records;
}

/**
 * Stable dedupe key for an export record. Observations and id-bearing
 * reflections key on their OM id; legacy string reflections (which have no
 * id) fall back to a length-prefixed content prefix.
 *
 * This key is per-session — the bridge keeps an in-memory Set keyed by this
 * value so repeated session_compact events do not re-export the same OM
 * record. Content-hash dedupe at the worker level (planned in U3) gives a
 * second layer that survives across processes.
 */
export function dedupeKey(rec: ExportRecord): string {
	if (rec.id) return `${rec.kind}:id:${rec.id}`;
	const sample = rec.content.slice(0, 80);
	return `${rec.kind}:content:${rec.content.length}:${sample}`;
}

export interface ExportContext {
	/** pi-mem session id ('content session id') or null if unknown. */
	contentSessionId: string | null;
	/** Project name shared with pi-mem. */
	project: string;
	/** Absolute path to the source session JSONL, or null when ephemeral. */
	sessionFile: string | null;
}

export interface ExportPayload {
	contentSessionId: string | null;
	project: string;
	platformSource: "om-bridge";
	source: "pi-observational-memory";
	kind: "observation" | "reflection";
	content: string;
	om_id?: string;
	/**
	 * Worker v12.1.0+ reads `om_relevance` (not `relevance`) on the
	 * /api/sessions/om-observations endpoint, so we send it with that name.
	 */
	om_relevance?: Relevance;
	om_timestamp?: string;
	/**
	 * Worker v12.1.0+ accepts either `om_source_entry_ids` or
	 * `source_entry_ids` (via `??` fallback). We send the canonical name.
	 */
	om_source_entry_ids?: string[];
	session_file?: string | null;
}

/**
 * Build the worker request body for an export record. Provenance fields
 * (om_id, source_entry_ids, session_file) are sent even before the worker
 * persists them as first-class columns — that work is U3. Until then, the
 * worker simply ignores unknown fields, but the wire format is stable so
 * the bridge does not need a follow-up change once U3 lands.
 */
export function formatExportPayload(rec: ExportRecord, ctx: ExportContext): ExportPayload {
	return {
		contentSessionId: ctx.contentSessionId,
		project: ctx.project,
		platformSource: "om-bridge",
		source: "pi-observational-memory",
		kind: rec.kind,
		content: rec.content,
		om_id: rec.id,
		om_relevance: rec.relevance,
		om_timestamp: rec.timestamp,
		om_source_entry_ids: rec.sourceEntryIds,
		session_file: ctx.sessionFile,
	};
}
