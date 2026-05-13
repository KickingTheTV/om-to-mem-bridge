import { describe, expect, test } from "bun:test";

import { DEFAULTS as BRIDGE_DEFAULTS, type BridgeConfig } from "../config.ts";
import { runCompact, type CompactRunInputs, type Fetcher } from "../index.ts";
import type { OMMemoryState, OMObservation } from "../exporter.ts";

function obs(id: string, relevance: OMObservation["relevance"]): OMObservation {
	return { id, content: `c-${id}`, timestamp: "2026-05-08 03:00", relevance };
}

function makeCfg(over: Partial<BridgeConfig> = {}): BridgeConfig {
	return {
		...BRIDGE_DEFAULTS,
		enabled: true,
		...over,
	};
}

function captureFetcher(): { fetcher: Fetcher; bodies: unknown[]; urls: string[] } {
	const bodies: unknown[] = [];
	const urls: string[] = [];
	const fetcher: Fetcher = async (url: string, init: RequestInit) => {
		urls.push(url);
		bodies.push(typeof init.body === "string" ? JSON.parse(init.body) : init.body);
		return { ok: true, status: 200 };
	};
	return { fetcher, bodies, urls };
}

function baseInputs(over: Partial<CompactRunInputs> = {}): CompactRunInputs {
	const state: OMMemoryState = over.getMemoryState
		? // when caller supplies its own state, this branch is unused
			{ committedObs: [], pendingObs: [], reflections: [] }
		: {
				committedObs: [
					obs("aaaaaaaaaaaa", "low"),
					obs("bbbbbbbbbbbb", "medium"),
					obs("cccccccccccc", "high"),
					obs("dddddddddddd", "critical"),
				],
				pendingObs: [obs("ee", "critical")],
				reflections: ["legacy reflection one", { id: "111111111111", content: "structured reflection" }],
			};

	const { fetcher } = captureFetcher();

	return {
		cfg: makeCfg(),
		cwd: "/tmp/some-project",
		sessionFile: "/tmp/sessions/abc.jsonl",
		entries: [{}, {}],
		getMemoryState: over.getMemoryState ?? (() => state),
		exported: new Set<string>(),
		fetcher,
		...over,
	};
}

describe("runCompact", () => {
	test("skips export when bridge is disabled", () => {
		const inputs = baseInputs({ cfg: makeCfg({ enabled: false }) });
		const report = runCompact(inputs);
		expect(report.skippedReason).toBe("disabled");
		expect(report.exportedCount).toBe(0);
	});

	test("skips when pi-observational-memory is unavailable", () => {
		const inputs = baseInputs({ getMemoryState: null });
		const report = runCompact(inputs);
		expect(report.skippedReason).toBe("om-unavailable");
		expect(report.exportedCount).toBe(0);
	});

	test("skips when getMemoryState throws", () => {
		const inputs = baseInputs({
			getMemoryState: () => {
				throw new Error("boom");
			},
		});
		const report = runCompact(inputs);
		expect(report.skippedReason).toBe("memory-state-error");
		expect(report.exportedCount).toBe(0);
	});

	test("forwards high+critical observations and all reflections", () => {
		const { fetcher, bodies, urls } = captureFetcher();
		const inputs = baseInputs({ fetcher });
		const report = runCompact(inputs);
		expect(report.skippedReason).toBeUndefined();
		// 2 high+critical observations + 2 reflections = 4
		expect(report.exportedCount).toBe(4);
		expect(report.selectedRecords.map((r) => r.kind)).toEqual([
			"observation",
			"observation",
			"reflection",
			"reflection",
		]);

		// Worker URL is a single endpoint; provenance lives in the body.
		// Worker v12.1.0+ added /api/sessions/om-observations as the dedicated
		// endpoint for bridge submissions (the older /observations endpoint
		// silently rejected our payloads as privacy-skipped tool observations).
		expect(urls.every((u) => u.endsWith("/api/sessions/om-observations"))).toBe(true);

		const observationBodies = bodies.filter(
			(b: any) => b.kind === "observation",
		) as Array<{ kind: string; om_id: string; om_relevance: string; session_file: string }>;
		expect(observationBodies.map((b) => b.om_id).sort()).toEqual(["cccccccccccc", "dddddddddddd"]);
		expect(observationBodies.every((b) => b.session_file === "/tmp/sessions/abc.jsonl")).toBe(true);
		expect(
			observationBodies.every((b) => b.om_relevance === "high" || b.om_relevance === "critical"),
		).toBe(true);
	});

	test("dedupes repeat exports across multiple compactions", () => {
		const { fetcher, bodies } = captureFetcher();
		const exported = new Set<string>();

		// First compaction sees 4 records.
		runCompact({ ...baseInputs({ fetcher }), exported });
		expect(bodies.length).toBe(4);

		// Second compaction with the SAME memory state should send 0 new records.
		runCompact({ ...baseInputs({ fetcher }), exported });
		expect(bodies.length).toBe(4); // unchanged
	});

	test("new high observation in second compaction is forwarded", () => {
		const { fetcher } = captureFetcher();
		const exported = new Set<string>();

		const firstState: OMMemoryState = {
			committedObs: [obs("aaaaaaaaaaaa", "high")],
			pendingObs: [],
			reflections: [],
		};
		const secondState: OMMemoryState = {
			committedObs: [obs("aaaaaaaaaaaa", "high"), obs("bbbbbbbbbbbb", "critical")],
			pendingObs: [],
			reflections: [],
		};

		const r1 = runCompact({
			...baseInputs({ fetcher, getMemoryState: () => firstState }),
			exported,
		});
		expect(r1.exportedCount).toBe(1);

		const r2 = runCompact({
			...baseInputs({ fetcher, getMemoryState: () => secondState }),
			exported,
		});
		// Second call: only the new "bbbb..." observation should fire.
		expect(r2.exportedCount).toBe(1);
		expect(r2.payloads[0]).toMatchObject({ om_id: "bbbbbbbbbbbb" });
	});

	test("derives project from cwd basename when no override is set", () => {
		const { fetcher, bodies } = captureFetcher();
		runCompact(
			baseInputs({
				fetcher,
				cwd: "/tmp/foo-bar-baz",
				exported: new Set<string>(),
			}),
		);
		expect((bodies[0] as { project: string }).project).toBe("pi-foo-bar-baz");
	});

	test("respects projectOverride from config", () => {
		const { fetcher, bodies } = captureFetcher();
		runCompact(
			baseInputs({
				fetcher,
				cfg: makeCfg({ projectOverride: "explicit-project" }),
			}),
		);
		expect((bodies[0] as { project: string }).project).toBe("explicit-project");
	});

	test("missing session file results in null session_file but still exports", () => {
		const { fetcher, bodies } = captureFetcher();
		const r = runCompact(
			baseInputs({
				fetcher,
				sessionFile: null,
			}),
		);
		expect(r.exportedCount).toBe(4);
		expect((bodies[0] as { session_file: unknown }).session_file).toBeNull();
	});

	test("relevance filter override is honored", () => {
		const { fetcher, bodies } = captureFetcher();
		const r = runCompact(
			baseInputs({
				fetcher,
				cfg: makeCfg({ relevanceFilter: new Set(["medium", "high", "critical"]) }),
			}),
		);
		const ids = (bodies as Array<{ kind: string; om_id?: string }>)
			.filter((b) => b.kind === "observation")
			.map((b) => b.om_id)
			.sort();
		expect(ids).toEqual(["bbbbbbbbbbbb", "cccccccccccc", "dddddddddddd"]);
		expect(r.exportedCount).toBe(5); // 3 obs + 2 reflections
	});

	test("fetcher errors are swallowed and do not bubble up", async () => {
		const failing: Fetcher = () => Promise.reject(new Error("network down"));
		const inputs = baseInputs({ fetcher: failing });
		// Should not throw synchronously.
		const r = runCompact(inputs);
		// Records were still considered exported (we POSTed them; failure is async).
		expect(r.exportedCount).toBe(4);
		// Wait one microtask for the swallowed rejection to settle.
		await Promise.resolve();
	});
});
