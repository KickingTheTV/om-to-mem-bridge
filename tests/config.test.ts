import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEFAULTS, loadBridgeConfig } from "../config.ts";

let agentDir: string;
let cwd: string;

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "om-bridge-agent-"));
	cwd = mkdtempSync(join(tmpdir(), "om-bridge-cwd-"));
});

afterEach(() => {
	rmSync(agentDir, { recursive: true, force: true });
	rmSync(cwd, { recursive: true, force: true });
});

function writeGlobal(cfg: unknown): void {
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify(cfg, null, 2));
}

function writeProject(cfg: unknown): void {
	const dir = join(cwd, ".pi");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "settings.json"), JSON.stringify(cfg, null, 2));
}

describe("loadBridgeConfig", () => {
	test("defaults to disabled with high+critical filter", () => {
		const cfg = loadBridgeConfig({ cwd, agentDir, env: {} });
		expect(cfg.enabled).toBe(false);
		expect(cfg.workerHost).toBe("127.0.0.1");
		expect(cfg.workerPort).toBe(37777);
		expect([...cfg.relevanceFilter].sort()).toEqual(["critical", "high"]);
		expect(cfg.exportAllObservations).toBe(false);
		expect(cfg.exportReflections).toBe(true);
		expect(cfg.projectOverride).toBeNull();
	});

	test("reads enabled flag from global settings", () => {
		writeGlobal({ "om-to-mem-bridge": { enabled: true } });
		const cfg = loadBridgeConfig({ cwd, agentDir, env: {} });
		expect(cfg.enabled).toBe(true);
	});

	test("project overrides global", () => {
		writeGlobal({ "om-to-mem-bridge": { enabled: true, workerPort: 11111 } });
		writeProject({ "om-to-mem-bridge": { workerPort: 22222 } });
		const cfg = loadBridgeConfig({ cwd, agentDir, env: {} });
		expect(cfg.workerPort).toBe(22222);
		expect(cfg.enabled).toBe(true);
	});

	test("env CLAUDE_MEM_PORT/HOST override settings", () => {
		writeGlobal({ "om-to-mem-bridge": { workerHost: "settings-host", workerPort: 1 } });
		const cfg = loadBridgeConfig({
			cwd,
			agentDir,
			env: { CLAUDE_MEM_HOST: "env-host", CLAUDE_MEM_PORT: "9999" },
		});
		expect(cfg.workerHost).toBe("env-host");
		expect(cfg.workerPort).toBe(9999);
	});

	test("rejects malformed relevanceFilter and falls back to default", () => {
		writeGlobal({
			"om-to-mem-bridge": { relevanceFilter: ["nonsense", 7, "high"] },
		});
		const cfg = loadBridgeConfig({ cwd, agentDir, env: {} });
		// "high" is the only valid entry, so it survives and replaces the default
		expect([...cfg.relevanceFilter]).toEqual(["high"]);
	});

	test("empty relevanceFilter array does NOT zero out the default", () => {
		writeGlobal({ "om-to-mem-bridge": { relevanceFilter: [] } });
		const cfg = loadBridgeConfig({ cwd, agentDir, env: {} });
		expect([...cfg.relevanceFilter].sort()).toEqual(["critical", "high"]);
	});

	test("non-object 'om-to-mem-bridge' value is ignored", () => {
		writeGlobal({ "om-to-mem-bridge": [1, 2, 3] });
		const cfg = loadBridgeConfig({ cwd, agentDir, env: {} });
		expect(cfg).toMatchObject({ enabled: DEFAULTS.enabled });
	});

	test("malformed JSON does not throw", () => {
		writeFileSync(join(agentDir, "settings.json"), "{");
		expect(() => loadBridgeConfig({ cwd, agentDir, env: {} })).not.toThrow();
	});
});
