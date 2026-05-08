# om-to-mem-bridge

A small Pi extension that forwards high-signal output from
[`pi-observational-memory`][om] (OM) into the [`pi-mem`][pi-mem]
(claude-mem) worker after each in-session compaction, so OM's structured
within-session memory survives across sessions through pi-mem's
cross-session search and context injection.

## Why

`pi-observational-memory` is precise within a session but session-local —
its observations and reflections live in the session JSONL file and reset
when a new session starts. `pi-mem` (`pi-agent-memory`) is cross-session
and cross-engine but, run alone alongside OM, captures every raw tool
result and reinjects context every turn, which duplicates work and burns
tokens.

This bridge bolts the two together: OM stays the structured working
memory; pi-mem becomes a higher-signal long-term store seeded by OM's
finalized compaction output (high/critical observations + all
reflections). Together with the `pi-mem` capture/injection controls
introduced alongside this bridge, the combination produces less duplicate
capture and lower-noise context injection without sacrificing
cross-session memory.

This implements unit U2 of `docs/plans/2026-05-08-001-feat-pi-memory-integration-plan.md`.

## What it does

On each `session_compact` event, the bridge:

1. Pulls the finalized branch entries from Pi's session manager.
2. Calls OM's `getMemoryState(entries)` to read finalized memory.
3. Filters committed observations to high+critical relevance by default
   (configurable) and includes all reflections.
4. Dedupes against records already exported within this session.
5. Fires a `POST /api/sessions/observations` for each new record,
   including provenance metadata: `om_id`, `relevance`, `om_timestamp`,
   `source_entry_ids`, `session_file`, and `kind`.

The bridge fails open: if OM is not installed, the pi-mem worker is
unreachable, or the session is ephemeral, it logs and continues.
Compaction itself is never blocked.

## Install / wire-up

The bridge is a standalone Pi extension. Pi auto-discovers extensions in
`~/.pi/agent/extensions/`. Symlink (or copy) this directory there:

```sh
ln -s "$PWD" ~/.pi/agent/extensions/om-to-mem-bridge
```

Then enable it in `~/.pi/agent/settings.json` (or a project-local
`<repo>/.pi/settings.json`). See [`settings.example.json`](./settings.example.json).

The bridge depends on:
- `pi-observational-memory` installed and active (so `getMemoryState`
  resolves)
- `pi-mem` (`pi-agent-memory`) installed and the claude-mem worker
  running on `127.0.0.1:37777`

Without either dependency the bridge degrades to a no-op rather than
breaking the agent session.

## Configuration

Settings under the `om-to-mem-bridge` namespace in `settings.json`:

| Key | Default | Description |
|---|---|---|
| `enabled` | `false` | Master switch. The bridge is opt-in. |
| `workerHost` | `127.0.0.1` | Override the pi-mem worker host (also overridable via `CLAUDE_MEM_HOST`). |
| `workerPort` | `37777` | Override the pi-mem worker port (also overridable via `CLAUDE_MEM_PORT`). |
| `relevanceFilter` | `["high", "critical"]` | Which committed-observation relevance levels are exported. |
| `exportAllObservations` | `false` | When `true`, ignores `relevanceFilter` and exports every committed observation. |
| `exportReflections` | `true` | When `false`, suppresses reflection export. |
| `projectOverride` | `null` | Project name sent to pi-mem; defaults to `pi-<basename(cwd)>` or `PI_MEM_PROJECT`. |

## Commands

`/om-bridge-status` — prints the bridge state, target worker, relevance
filter, and per-session export count.

## Tests

```sh
bun test
```

The exporter and config modules are pure functions and have full unit
coverage. The `runCompact` integration test exercises the
`session_compact` decision logic end-to-end against a captured fetcher
without needing a live worker.

[om]: https://www.npmjs.com/package/pi-observational-memory
[pi-mem]: https://www.npmjs.com/package/pi-agent-memory
