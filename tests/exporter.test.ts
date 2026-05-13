import { describe, expect, test } from "bun:test";

import {
	DEFAULT_HIGH_SIGNAL_RELEVANCE,
	dedupeKey,
	formatExportPayload,
	selectExports,
	type ExportRecord,
	type OMMemoryState,
	type OMObservation,
} from "../exporter.ts";

function obs(partial: Partial<OMObservation> & { id: string; relevance: OMObservation["relevance"] }): OMObservation {
	return {
		id: partial.id,
		content: partial.content ?? `content for ${partial.id}`,
		timestamp: partial.timestamp ?? "2026-05-08 03:00",
		relevance: partial.relevance,
		sourceEntryIds: partial.sourceEntryIds,
	};
}

function state(over: Partial<OMMemoryState> = {}): OMMemoryState {
	return {
		reflections: over.reflections ?? [],
		committedObs: over.committedObs ?? [],
		pendingObs: over.pendingObs ?? [],
	};
}

describe("DEFAULT_HIGH_SIGNAL_RELEVANCE", () => {
	test("is high+critical only by default", () => {
		expect([...DEFAULT_HIGH_SIGNAL_RELEVANCE].sort()).toEqual(["critical", "high"]);
	});
});

describe("selectExports", () => {
	test("returns empty when there is no committed memory", () => {
		expect(selectExports(state())).toEqual([]);
	});

	test("filters committed observations to high+critical by default", () => {
		const result = selectExports(
			state({
				committedObs: [
					obs({ id: "aaaaaaaaaaaa", relevance: "low" }),
					obs({ id: "bbbbbbbbbbbb", relevance: "medium" }),
					obs({ id: "cccccccccccc", relevance: "high" }),
					obs({ id: "dddddddddddd", relevance: "critical" }),
				],
			}),
		);
		const ids = result.filter((r) => r.kind === "observation").map((r) => r.id);
		expect(ids.sort()).toEqual(["cccccccccccc", "dddddddddddd"]);
	});

	test("never exports pending observations", () => {
		const result = selectExports(
			state({
				committedObs: [],
				pendingObs: [obs({ id: "eeeeeeeeeeee", relevance: "critical" })],
			}),
		);
		expect(result).toEqual([]);
	});

	test("preserves observation provenance fields on the export record", () => {
		const result = selectExports(
			state({
				committedObs: [
					obs({
						id: "ffffffffffff",
						relevance: "high",
						timestamp: "2026-05-08 04:30",
						sourceEntryIds: ["entry-1", "entry-2"],
					}),
				],
			}),
		);
		expect(result[0]).toMatchObject({
			kind: "observation",
			id: "ffffffffffff",
			relevance: "high",
			timestamp: "2026-05-08 04:30",
			sourceEntryIds: ["entry-1", "entry-2"],
		});
	});

	test("exports all reflections regardless of observation relevance gate", () => {
		const result = selectExports(
			state({
				committedObs: [],
				reflections: [
					"legacy reflection without id",
					{ id: "111111111111", content: "structured reflection", supportingObservationIds: ["aa"] },
				],
			}),
		);
		expect(result).toHaveLength(2);
		expect(result[0]).toEqual({ kind: "reflection", content: "legacy reflection without id" });
		expect(result[1]).toEqual({ kind: "reflection", id: "111111111111", content: "structured reflection" });
	});

	test("skips empty / whitespace reflections", () => {
		const result = selectExports(
			state({
				reflections: ["", "   ", { id: "222222222222", content: "" }],
			}),
		);
		expect(result).toEqual([]);
	});

	test("exportAllObservations bypasses the relevance filter", () => {
		const result = selectExports(
			state({
				committedObs: [
					obs({ id: "lo", relevance: "low" }),
					obs({ id: "me", relevance: "medium" }),
				],
			}),
			{ exportAllObservations: true },
		);
		expect(result.map((r) => r.id)).toEqual(["lo", "me"]);
	});

	test("exportReflections=false suppresses reflections", () => {
		const result = selectExports(
			state({
				reflections: ["a reflection"],
				committedObs: [obs({ id: "hi", relevance: "high" })],
			}),
			{ exportReflections: false },
		);
		expect(result.map((r) => r.kind)).toEqual(["observation"]);
	});

	test("custom highSignalRelevance overrides the default", () => {
		const result = selectExports(
			state({
				committedObs: [
					obs({ id: "lo", relevance: "low" }),
					obs({ id: "me", relevance: "medium" }),
					obs({ id: "hi", relevance: "high" }),
				],
			}),
			{ highSignalRelevance: new Set(["medium", "high", "critical"]) },
		);
		expect(result.map((r) => r.id)).toEqual(["me", "hi"]);
	});
});

describe("dedupeKey", () => {
	test("uses id when present so repeated exports of the same OM record collapse", () => {
		const a: ExportRecord = { kind: "observation", id: "abcdef012345", content: "x" };
		const b: ExportRecord = { kind: "observation", id: "abcdef012345", content: "different content" };
		expect(dedupeKey(a)).toBe(dedupeKey(b));
	});

	test("differentiates observation vs reflection with the same id", () => {
		expect(dedupeKey({ kind: "observation", id: "111111111111", content: "x" })).not.toBe(
			dedupeKey({ kind: "reflection", id: "111111111111", content: "x" }),
		);
	});

	test("falls back to content-keyed dedupe when no id is present", () => {
		const r: ExportRecord = { kind: "reflection", content: "Legacy reflection text." };
		const r2: ExportRecord = { kind: "reflection", content: "Legacy reflection text." };
		expect(dedupeKey(r)).toBe(dedupeKey(r2));
	});

	test("content-keyed dedupe distinguishes different prefixes", () => {
		const a: ExportRecord = { kind: "reflection", content: "Reflection one." };
		const b: ExportRecord = { kind: "reflection", content: "Reflection two." };
		expect(dedupeKey(a)).not.toBe(dedupeKey(b));
	});
});

describe("formatExportPayload", () => {
	test("emits provenance fields for an observation", () => {
		const payload = formatExportPayload(
			{
				kind: "observation",
				id: "abcdef012345",
				content: "an observation",
				relevance: "high",
				timestamp: "2026-05-08 03:00",
				sourceEntryIds: ["entry-7"],
			},
			{
				contentSessionId: "pi-foo-1",
				project: "pi-foo",
				sessionFile: "/tmp/sessions/foo.jsonl",
			},
		);
		expect(payload).toEqual({
			contentSessionId: "pi-foo-1",
			project: "pi-foo",
			platformSource: "om-bridge",
			source: "pi-observational-memory",
			kind: "observation",
			content: "an observation",
			om_id: "abcdef012345",
			om_relevance: "high",
			om_timestamp: "2026-05-08 03:00",
			om_source_entry_ids: ["entry-7"],
			session_file: "/tmp/sessions/foo.jsonl",
		});
	});

	test("handles missing provenance gracefully", () => {
		const payload = formatExportPayload(
			{ kind: "reflection", content: "legacy reflection" },
			{ contentSessionId: null, project: "pi-x", sessionFile: null },
		);
		expect(payload.om_id).toBeUndefined();
		expect(payload.om_relevance).toBeUndefined();
		expect(payload.om_source_entry_ids).toBeUndefined();
		expect(payload.session_file).toBeNull();
		expect(payload.contentSessionId).toBeNull();
	});
});
