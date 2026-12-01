import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { collectActiveSubagents, parseEtime, PiHelperTracker, piPidFromProcessInfo, readClaudeSubagents } from "../lib/subagents.mjs";

const root = realpathSync(mkdtempSync(join(tmpdir(), "overlook-unit-")));
after(() => rmSync(root, { recursive: true, force: true }));

const iso = (ms) => new Date(ms).toISOString();
const line = (obj) => `${JSON.stringify(obj)}\n`;

function writeChild(dir, name, { parent, mode = "background", launchMs, agent = "scout" }) {
	const path = join(dir, `${name}.jsonl`);
	writeFileSync(
		path,
		line({ type: "session", version: 3, id: name, timestamp: iso(launchMs), cwd: root, ...(parent ? { parentSession: parent } : {}) }) +
			line({ type: "custom", customType: "pi-subagents_launch_metadata", data: { version: 1, timestamp: iso(launchMs), name, agent, mode } }),
	);
	return path;
}

function settle(parent, childPath, atMs, customType = "subagent_result") {
	appendFileSync(parent, line({ type: "custom_message", customType, details: { sessionFile: childPath }, timestamp: iso(atMs) }));
}

const piAgent = (pane_id, sessionFile) => ({
	pane_id,
	workspace_id: "w1",
	tab_id: "w1:t1",
	agent: "pi",
	agent_status: "working",
	agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: sessionFile },
});

function fixture(nowMs) {
	const dir = join(root, `sessions-${Math.random().toString(36).slice(2, 8)}`);
	mkdirSync(dir, { recursive: true });
	const parent = join(dir, "parent.jsonl");
	writeFileSync(parent, line({ type: "session", version: 3, id: "parent", timestamp: iso(nowMs - 600_000), cwd: root }));
	const calls = { ps: 0, processInfo: 0 };
	const procs = [];
	const tracker = new PiHelperTracker({
		now: () => nowMs,
		processStartMs: () => nowMs - 300_000, // parent pi started 5 minutes ago
		listProcesses: () => {
			calls.ps++;
			return procs;
		},
	});
	const processInfo = async () => {
		calls.processInfo++;
		return { foreground_processes: [{ pid: 4242, name: "node", argv0: "pi" }] };
	};
	const snapshot = { agents: [piAgent("w1:p1", parent)] };
	return { dir, parent, calls, procs, tracker, processInfo, snapshot, collect: () => tracker.collect(snapshot, processInfo) };
}

test("parseEtime and piPidFromProcessInfo", () => {
	assert.equal(parseEtime("00:07"), 7_000);
	assert.equal(parseEtime("01:02:03"), 3_723_000);
	assert.equal(parseEtime("2-00:00:01"), 172_801_000);
	assert.equal(parseEtime("junk"), undefined);
	assert.equal(
		piPidFromProcessInfo({ foreground_processes: [{ pid: 1, name: "claude" }, { pid: 2, name: "node", argv0: "pi" }] }),
		2,
	);
	assert.equal(piPidFromProcessInfo({ foreground_processes: [{ pid: 3, name: "pi" }] }), 3);
	assert.equal(piPidFromProcessInfo({ foreground_processes: [{ pid: 4, name: "node", argv0: "node" }] }), undefined);
});

test("Pi: a running background helper shows; interactive, foreign-parent, standalone and pre-parent children never do", async () => {
	const nowMs = Date.now();
	const f = fixture(nowMs);
	const launch = nowMs - 60_000;
	writeChild(f.dir, "running", { parent: f.parent, launchMs: launch });
	writeChild(f.dir, "interactive", { parent: f.parent, launchMs: launch, mode: "interactive" });
	writeChild(f.dir, "foreign", { parent: join(f.dir, "other.jsonl"), launchMs: launch });
	writeChild(f.dir, "standalone", { launchMs: launch });
	const old = writeChild(f.dir, "earlier-run", { parent: f.parent, launchMs: nowMs - 3_600_000 });
	utimesSync(old, new Date(nowMs - 3_600_000), new Date(nowMs - 3_600_000));
	// MCP servers and bash tool calls are children of the parent pi too; only `pi` children count.
	f.procs.push(
		{ pid: 10, ppid: 4242, startMs: launch + 400, comm: "pi" },
		{ pid: 11, ppid: 4242, startMs: launch, comm: "npm" },
		{ pid: 12, ppid: 4242, startMs: launch, comm: "/bin/bash" },
		{ pid: 13, ppid: 4242, startMs: launch, comm: "/bin/bash" },
		{ pid: 14, ppid: 9999, startMs: launch, comm: "pi" },
	);
	const byPane = await f.collect();
	assert.deepEqual(byPane.get("w1:p1"), [{ key: join(f.dir, "running.jsonl"), name: "running", agent: "scout" }]);
});

test("Pi: a parallel batch whose early finishers are settled leaves the one live pid to the unfinished helper", async () => {
	const nowMs = Date.now();
	const f = fixture(nowMs);
	const launch = nowMs - 30_000;
	const a = writeChild(f.dir, "a", { parent: f.parent, launchMs: launch });
	writeChild(f.dir, "b", { parent: f.parent, launchMs: launch });
	const c = writeChild(f.dir, "c", { parent: f.parent, launchMs: launch });
	f.procs.push({ pid: 20, ppid: 4242, startMs: launch + 200, comm: "pi" });

	settle(f.parent, a, launch + 10_000);
	settle(f.parent, c, launch + 12_000, "subagent_ping");
	assert.deepEqual((await f.collect()).get("w1:p1")?.map((i) => i.name), ["b"]);

	// The parent recording b's result collapses it even if its pid lingers for a moment.
	settle(f.parent, join(f.dir, "b.jsonl"), launch + 20_000);
	assert.equal((await f.collect()).get("w1:p1"), undefined);
});

test("Pi: no live child pi process means no row (finished or stopped without a recorded result)", async () => {
	const nowMs = Date.now();
	const f = fixture(nowMs);
	writeChild(f.dir, "gone", { parent: f.parent, launchMs: nowMs - 30_000 });
	f.procs.push(
		{ pid: 30, ppid: 4242, startMs: nowMs - 200_000, comm: "pi" }, // an older child, outside the launch window
		{ pid: 31, ppid: 4242, startMs: nowMs - 29_500, comm: "/bin/bash" }, // a tool call, not a helper
		{ pid: 32, ppid: 4242, startMs: nowMs - 29_500, comm: "npm" }, // an MCP server, not a helper
	);
	assert.equal((await f.collect()).get("w1:p1"), undefined);
});

test("Pi: quiet ticks spawn no ps, and the parent pid is looked up once", async () => {
	const nowMs = Date.now();
	const f = fixture(nowMs);
	const done = writeChild(f.dir, "done", { parent: f.parent, launchMs: nowMs - 30_000 });
	settle(f.parent, done, nowMs - 1_000);
	for (let i = 0; i < 3; i++) await f.collect();
	assert.equal(f.calls.ps, 0);
	// A resume of the same helper is a new launch after its old result: it counts again.
	appendFileSync(
		done,
		line({ type: "custom", customType: "pi-subagents_launch_metadata", data: { timestamp: iso(nowMs - 500), name: "done", mode: "background" } }),
	);
	f.procs.push({ pid: 40, ppid: 4242, startMs: nowMs - 400, comm: "pi" });
	assert.deepEqual((await f.collect()).get("w1:p1")?.map((i) => i.name), ["done"]);
	assert.equal(f.calls.ps, 1);
	// pid 4242 isn't a real process here, so the cache re-asks Herdr; with a live pid it would not.
	const live = new PiHelperTracker({ now: () => nowMs, processStartMs: () => nowMs - 1, listProcesses: () => [] });
	let asked = 0;
	const info = async () => {
		asked++;
		return { foreground_processes: [{ pid: process.pid, name: "pi" }] };
	};
	for (let i = 0; i < 3; i++) await live.collect(f.snapshot, info);
	assert.equal(asked, 1);
});

test("Claude: agent_session-scoped .meta.json rows honour finished, stoppedByUser and aborted foreground runs", async () => {
	const claudeDir = join(root, ".claude");
	const nowMs = Date.now();
	const slug = root.replace(/[^a-zA-Z0-9-]/g, "-");
	const transcript = join(claudeDir, "projects", slug, "csess.jsonl");
	const subDir = join(claudeDir, "projects", slug, "csess", "subagents");
	mkdirSync(subDir, { recursive: true });
	writeFileSync(transcript, "{}\n");
	const meta = (name, body) => writeFileSync(join(subDir, `agent-${name}.meta.json`), JSON.stringify(body));
	meta("bg1", { agentType: "Explore", description: "Map endpoints", requestShape: "background" });
	meta("fin", { agentType: "Explore", description: "Done", finished: true });
	meta("stop", { agentType: "Explore", description: "Stopped", stoppedByUser: true });
	meta("aborted", { agentType: "general-purpose", description: "Aborted", requestShape: "foreground" });
	meta("stale", { agentType: "Explore", description: "Abandoned 31 min ago", requestShape: "background" });
	const stale = new Date(nowMs - 31 * 60_000);
	utimesSync(join(subDir, "agent-stale.meta.json"), stale, stale);
	meta("recent", { agentType: "Explore", description: "Quiet 29 min", requestShape: "background" });
	const recent = new Date(nowMs - 29 * 60_000);
	utimesSync(join(subDir, "agent-recent.meta.json"), recent, recent);
	const past = new Date(nowMs - 5_000);
	utimesSync(join(subDir, "agent-aborted.meta.json"), past, past);
	// Another session in the same folder never bleeds into this pane.
	mkdirSync(join(claudeDir, "projects", slug, "other", "subagents"), { recursive: true });
	writeFileSync(join(claudeDir, "projects", slug, "other", "subagents", "agent-x.meta.json"), JSON.stringify({ agentType: "Explore" }));

	const claude = (pane_id, agent_session, agent_status = "idle") => ({ pane_id, workspace_id: "w1", tab_id: "w1:t1", agent: "claude", agent_status, cwd: root, agent_session });
	const byPath = claude("w2:p1", { kind: "path", value: transcript });
	const byId = claude("w2:p2", { kind: "id", value: "csess" });
	const none = claude("w2:p3", null, "working");
	// The 30-minute staleness cutoff drops an abandoned run (no finished flag) but keeps one quiet for 29 minutes.
	// Rows are in start (birth time) order, which backdating mtime changes on macOS but not on Linux: compare by key.
	const expected = [
		{ key: "bg1", title: "Map endpoints", agent: "Explore" },
		{ key: "recent", title: "Quiet 29 min", agent: "Explore" },
	];
	const byKey = (items) => [...items].sort((a, b) => a.key.localeCompare(b.key));
	assert.deepEqual(byKey(readClaudeSubagents(byPath, claudeDir, nowMs)), expected);
	assert.deepEqual(byKey(readClaudeSubagents(byId, claudeDir, nowMs)), expected);

	const tracker = new PiHelperTracker({ listProcesses: () => assert.fail("no Pi panes, no ps") });
	const all = await collectActiveSubagents({ agents: [byPath, none] }, { claudeDir, piTracker: tracker, processInfo: async () => ({}), nowMs });
	assert.deepEqual([...all.keys()], ["w2:p1"]);
});
