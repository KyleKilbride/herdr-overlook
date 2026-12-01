import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BridgedPiTracker, isBridgedPiCandidate, piScreenWorking, sessionDirName, sessionHash } from "../lib/bridged-pi.mjs";
import { projectSidebarEntries } from "../lib/sidebar.mjs";
import { PiHelperTracker } from "../lib/subagents.mjs";

const root = realpathSync(mkdtempSync(join(tmpdir(), "overlook-bridge-")));
after(() => rmSync(root, { recursive: true, force: true }));
const line = (obj) => `${JSON.stringify(obj)}\n`;

test("piScreenWorking follows Herdr's Pi rules", () => {
	assert.equal(piScreenWorking("\n Elapsed 0.0s\n\n ⠧ Working\n\n  Opus 5.5 1M  think:high\n ───\n >\n"), true);
	assert.equal(piScreenWorking("── ⠋ Working ──────────\n"), true);
	assert.equal(piScreenWorking("Working...\n"), true);
	assert.equal(piScreenWorking("  Opus 5.5 1M  think:high\n ───\n >\n"), false);
	assert.equal(piScreenWorking("I was Working on it\n"), false);
	assert.equal(piScreenWorking(""), false);
});

test("isBridgedPiCandidate: another agent's name under Pi's terminal title", () => {
	assert.equal(isBridgedPiCandidate({ agent: "claude", terminal_title: "π - herdr-overlook-plugin" }), true);
	assert.equal(isBridgedPiCandidate({ agent: "agy", terminal_title: "π - api" }), true);
	assert.equal(isBridgedPiCandidate({ agent: "pi", terminal_title: "π - api", agent_session: { kind: "path", value: "/s.jsonl" } }), false);
	assert.equal(
		isBridgedPiCandidate({ agent: "pi", terminal_title: "π - api", agent_session: { source: "herdr:claude", kind: "id", value: "uuid" } }),
		true,
		"pi label kept but the bridge's session took over",
	);
	assert.equal(isBridgedPiCandidate({ agent: "claude", terminal_title: "✳ Claude Code" }), false);
	assert.equal(isBridgedPiCandidate({ agent: "claude" }), false);
});

test("normalize: bridged pane reads as pi with its own working/done/idle and its session; real claude panes stay", async () => {
	const cwd = "/work/api";
	const sessionsRoot = join(root, "agent", "sessions");
	const dir = join(sessionsRoot, sessionDirName(cwd));
	mkdirSync(dir, { recursive: true });
	const parent = join(dir, "2026-12-01T10-00-00-000Z_parent.jsonl");
	writeFileSync(parent, line({ type: "session", version: 3, id: "parent", cwd }));
	writeFileSync(join(dir, "other.jsonl"), line({ type: "session", version: 3, id: "other", cwd }));

	const bridged = {
		pane_id: "w1:p1",
		workspace_id: "w1",
		tab_id: "w1:t1",
		agent: "claude",
		agent_status: "done",
		focused: false,
		terminal_title: "π - api",
		agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: "bridge-uuid" },
		tokens: { pi_subagents_work_v1: `${sessionHash(parent)}:1:${Date.now() + 30_000}` },
	};
	const realClaude = { pane_id: "w1:p2", workspace_id: "w1", tab_id: "w1:t2", agent: "claude", agent_status: "working", terminal_title: "✳ Claude Code" };
	const exitedPi = { pane_id: "w1:p3", workspace_id: "w1", tab_id: "w1:t3", agent: "claude", agent_status: "idle", terminal_title: "π - stale" };
	const snapshot = {
		workspaces: [{ workspace_id: "w1", label: "alpha" }],
		tabs: [
			{ tab_id: "w1:t1", workspace_id: "w1", label: "[1] api" },
			{ tab_id: "w1:t2", workspace_id: "w1", label: "[2] review" },
			{ tab_id: "w1:t3", workspace_id: "w1", label: "[3] old" },
		],
		panes: [{ pane_id: "w1:p1", tab_id: "w1:t1" }, { pane_id: "w1:p2", tab_id: "w1:t2" }, { pane_id: "w1:p3", tab_id: "w1:t3" }],
		agents: [bridged, realClaude, exitedPi],
	};

	let screen = " ⠧ Working\n >\n";
	let infoCalls = 0;
	const processInfo = async (paneId) => {
		infoCalls++;
		if (paneId !== "w1:p1") return { foreground_processes: [{ pid: 7, name: "claude", argv0: "claude" }] };
		return {
			foreground_processes: [
				{ pid: 9001, name: "2.1.333", argv0: "claude", argv: ["claude", "--output-format", "stream-json", "--input-format", "stream-json"] },
				{ pid: process.pid, name: "node", argv0: "pi", cwd },
			],
		};
	};
	const tracker = new BridgedPiTracker({ env: { HOME: join(root, "home"), PI_CODING_AGENT_DIR: join(root, "agent") } });
	// `focused` on the agent is focus within its tab (true here); only the snapshot's focused_pane_id marks it seen.
	const run = (focusedPane = "w1:p2") =>
		tracker.normalize(
			{ ...snapshot, focused_pane_id: focusedPane, agents: [{ ...bridged, focused: true }, realClaude, exitedPi] },
			{ processInfo, readPane: async () => screen },
		);

	let out = await run();
	const pane = () => out.agents.find((a) => a.pane_id === "w1:p1");
	assert.equal(pane().agent, "pi");
	assert.equal(pane().agent_status, "working", "Herdr said done; Pi's screen says working");
	assert.deepEqual(pane().agent_session, { source: "herdr-overlook", agent: "pi", kind: "path", value: parent });
	assert.deepEqual(out.agents[1], realClaude);
	assert.deepEqual(out.agents[2], exitedPi, "π title without a live pi process is left alone");
	assert.equal(projectSidebarEntries(out)[0].tokens.overlook_row, "[1] api · pi", "row names pi, not claude");

	screen = " >\n";
	out = await run();
	assert.equal(pane().agent_status, "done", "finished while unfocused");
	out = await run();
	assert.equal(pane().agent_status, "done", "stays unread");
	out = await run("w1:p1");
	assert.equal(pane().agent_status, "idle", "seen once focused");
	out = await run();
	assert.equal(pane().agent_status, "idle");
	assert.equal(infoCalls, 1 + 5, "the bridged pane is looked up once (pid cached); the π pane without Pi is re-asked each tick");

	// The token expires (no outstanding work): the resolved session stays while the same Pi runs.
	bridged.tokens = {};
	out = await run();
	assert.equal(pane().agent_session?.value, parent);
});

test("normalize learns session roots from un-hijacked Pi panes, and helper rows resolve on the bridged pane", async () => {
	const cwd = "/work/web";
	const sessionsRoot = join(root, "custom-profile", "sessions");
	const dir = join(sessionsRoot, sessionDirName(cwd));
	mkdirSync(dir, { recursive: true });
	const parent = join(dir, "parent.jsonl");
	const nowMs = Date.now();
	writeFileSync(parent, line({ type: "session", version: 3, id: "parent", cwd }));
	writeFileSync(
		join(dir, "child.jsonl"),
		line({ type: "session", version: 3, id: "child", cwd, parentSession: parent }) +
			line({ type: "custom", customType: "pi-subagents_launch_metadata", data: { timestamp: new Date(nowMs - 5_000).toISOString(), name: "web-scout", agent: "scout", mode: "background" } }),
	);
	const plainPi = {
		pane_id: "w2:p9",
		workspace_id: "w2",
		tab_id: "w2:t9",
		agent: "pi",
		agent_status: "idle",
		agent_session: { kind: "path", value: join(sessionsRoot, "--elsewhere--", "x.jsonl") },
	};
	const bridged = {
		pane_id: "w2:p1",
		workspace_id: "w2",
		tab_id: "w2:t1",
		agent: "claude",
		agent_status: "idle",
		terminal_title: "π - web",
		tokens: { pi_subagents_work_v1: `${sessionHash(parent)}:1:0` },
	};
	const processInfo = async () => ({ foreground_processes: [{ pid: process.pid, name: "node", argv0: "pi", cwd }] });
	const tracker = new BridgedPiTracker({ env: { HOME: join(root, "nohome") } });
	const out = await tracker.normalize({ agents: [plainPi, bridged] }, { processInfo, readPane: async () => "" });
	assert.equal(out.agents[1].agent_session?.value, parent);

	const helpers = new PiHelperTracker({
		now: () => nowMs,
		processStartMs: () => nowMs - 60_000,
		listProcesses: () => [{ pid: 55, ppid: process.pid, startMs: nowMs - 4_800, comm: "pi" }],
	});
	const byPane = await helpers.collect({ agents: out.agents.slice(1) }, processInfo);
	assert.deepEqual(byPane.get("w2:p1")?.map((i) => i.name), ["web-scout"]);
});

test("normalize: a pi pane holding the bridge's claude session keeps Herdr's status and gets Pi's session back", async () => {
	const cwd = "/work/docs";
	const dir = join(root, "agent", "sessions", sessionDirName(cwd));
	mkdirSync(dir, { recursive: true });
	const parent = join(dir, "docs-parent.jsonl");
	writeFileSync(parent, line({ type: "session", version: 3, id: "docs", cwd }));
	const agent = {
		pane_id: "w3:p1",
		workspace_id: "w3",
		tab_id: "w3:t1",
		agent: "pi",
		agent_status: "blocked",
		terminal_title: "π - docs",
		agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: "bridge-uuid" },
		tokens: { pi_subagents_work_v1: `${sessionHash(parent)}:2:0` },
	};
	let reads = 0;
	const tracker = new BridgedPiTracker({ env: { HOME: join(root, "h"), PI_CODING_AGENT_DIR: join(root, "agent") } });
	const out = await tracker.normalize(
		{ agents: [agent] },
		{ processInfo: async () => ({ foreground_processes: [{ pid: process.pid, name: "node", argv0: "pi", cwd }] }), readPane: async () => (reads++, "") },
	);
	assert.equal(out.agents[0].agent_status, "blocked");
	assert.equal(out.agents[0].agent_session?.value, parent);
	assert.equal(reads, 0, "no screen reads when Herdr still tracks Pi");
});
