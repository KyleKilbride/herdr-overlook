import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	applyConfigBlock,
	BLOCK_START,
	formatAgentRowLabel,
	formatSpaceHeader,
	hasForeignSidebarTable,
	isForegroundCommandRunning,
	machineIdentity,
	projectSidebarEntries,
	readInstanceId,
	remoteBridgeAttached,
	removeConfigBlock,
	resolvePaths,
	sessionFromSocketPath,
	siblingTerminalPanesToInspect,
} from "../lib/sidebar.mjs";

test("isForegroundCommandRunning: idle shells vs exec-replaced shells, scripts, -s/-c and argv[0] fallback", () => {
	const fg = (shell_pid, procs) => ({ pane_id: "w1:p2", shell_pid, foreground_processes: procs });
	const cases = [
		["empty foreground list", fg(100, []), false],
		["idle login zsh", fg(100, [{ pid: 100, name: "zsh", argv: ["-zsh"] }]), false],
		[
			"nested interactive shells",
			fg(100, [
				{ pid: 210, name: "bash", argv: ["bash", "-i"] },
				{ pid: 211, name: "xonsh", argv: ["xonsh"] },
			]),
			false,
		],
		["exec node server.js replacing the shell", fg(100, [{ pid: 100, name: "node", argv: ["node", "server.js"] }]), true],
		["bash -s", fg(100, [{ pid: 215, name: "bash", argv: ["bash", "-s"] }]), true],
		["bash script file", fg(100, [{ pid: 220, name: "bash", argv: ["bash", "/tmp/run.sh"] }]), true],
		["sh -c", fg(100, [{ pid: 230, name: "sh", argv: ["sh", "-c", "npm test"] }]), true],
		[
			"idle shell prompt (shell_pid) beside a background job's process",
			fg(100, [
				{ pid: 100, name: "zsh", argv: ["-zsh"] },
				{ pid: 250, name: "node", argv: ["node", "watch.js"] },
			]),
			true,
		],
		["only the interactive shell itself", fg(100, [{ pid: 100, name: "bash", argv: ["bash", "--login", "-i"] }]), false],
		["argv[0] fallback", fg(100, [{ pid: 240, name: "", argv0: null, argv: ["/usr/local/bin/vitest", "run"] }]), true],
	];
	for (const [name, info, expected] of cases) assert.equal(isForegroundCommandRunning(info), expected, name);
});

test("formatAgentRowLabel drops the agent suffix only when the tab label already names the agent", () => {
	const cases = [
		["pi", "pi", "pi"],
		["[1] pi", "pi", "[1] pi"],
		["[1] rebuild-user › pi", "pi", "[1] rebuild-user › pi"],
		["[3] host › repo › claude", "claude", "[3] host › repo › claude"],
		["[2] brief-reader", "pi", "[2] brief-reader · pi"],
		["api-work", "pi", "api-work · pi"],
		["pi-subagents", "pi", "pi-subagents · pi"],
	];
	for (const [tab, kind, expected] of cases) assert.equal(formatAgentRowLabel(tab, kind), expected, `${tab} + ${kind}`);
});

test("siblingTerminalPanesToInspect only inspects non-agent siblings of idle agents", () => {
	const snapshot = {
		workspaces: [{ workspace_id: "w1", label: "alpha" }],
		tabs: [
			{ tab_id: "w1:t1", workspace_id: "w1", label: "idle-with-term" },
			{ tab_id: "w1:t2", workspace_id: "w1", label: "idle-with-agent" },
			{ tab_id: "w1:t3", workspace_id: "w1", label: "working-with-term" },
		],
		panes: [
			{ pane_id: "w1:p1", tab_id: "w1:t1" },
			{ pane_id: "w1:p1-term", tab_id: "w1:t1" },
			{ pane_id: "w1:p2", tab_id: "w1:t2" },
			{ pane_id: "w1:p2-agent", tab_id: "w1:t2" },
			{ pane_id: "w1:p3", tab_id: "w1:t3" },
			{ pane_id: "w1:p3-term", tab_id: "w1:t3" },
		],
		agents: [
			{ pane_id: "w1:p1", workspace_id: "w1", tab_id: "w1:t1", agent: "pi", agent_status: "idle" },
			{ pane_id: "w1:p2", workspace_id: "w1", tab_id: "w1:t2", agent: "pi", agent_status: "idle" },
			{ pane_id: "w1:p2-agent", workspace_id: "w1", tab_id: "w1:t2", agent: "pi", agent_status: "idle" },
			{ pane_id: "w1:p3", workspace_id: "w1", tab_id: "w1:t3", agent: "pi", agent_status: "working" },
		],
	};
	assert.deepEqual([...siblingTerminalPanesToInspect(snapshot).entries()], [["w1:t1", ["w1:p1-term"]]]);
});

test("projectSidebarEntries: rank across Space -> Tab -> split pane, one header per Space, five glyphs, subagent overflow", () => {
	const snapshot = {
		workspaces: [
			{ workspace_id: "w1", label: "alpha" },
			{ workspace_id: "w2", label: "empty-space" },
			{ workspace_id: "w3", label: "beta" },
		],
		tabs: [
			{ tab_id: "w1:t1", workspace_id: "w1", label: "[1] main › pi" },
			{ tab_id: "w1:t2", workspace_id: "w1", label: "review" },
			{ tab_id: "w3:t1", workspace_id: "w3", label: "api" },
			{ tab_id: "w3:t2", workspace_id: "w3", label: "worker" },
		],
		panes: [
			{ pane_id: "w1:p1-right", tab_id: "w1:t1" },
			{ pane_id: "w1:p1-left", tab_id: "w1:t1" },
			{ pane_id: "w1:p2", tab_id: "w1:t2" },
			{ pane_id: "w3:p1", tab_id: "w3:t1" },
			{ pane_id: "w3:p2", tab_id: "w3:t2" },
		],
		layouts: [{ workspace_id: "w1", tab_id: "w1:t1", panes: [{ pane_id: "w1:p1-left" }, { pane_id: "w1:p1-right" }] }],
		agents: [
			{ pane_id: "w3:p2", workspace_id: "w3", tab_id: "w3:t2", agent: "pi", agent_status: "working" },
			{ pane_id: "w1:p2", workspace_id: "w1", tab_id: "w1:t2", agent: "pi", agent_status: "done" },
			{ pane_id: "w1:p1-right", workspace_id: "w1", tab_id: "w1:t1", agent: "pi", agent_status: "idle" },
			{ pane_id: "w3:p1", workspace_id: "w3", tab_id: "w3:t1", agent: "claude", agent_status: "blocked" },
			{ pane_id: "w1:p1-left", workspace_id: "w1", tab_id: "w1:t1", agent: "pi", agent_status: "idle" },
		],
	};
	const nine = Array.from({ length: 9 }, (_, i) => ({ key: `s${i + 1}`, name: `helper-${i + 1}`, agent: "scout" }));
	const projected = projectSidebarEntries(snapshot, {
		siblingRunningTabs: new Set(["w1:t2", "w3:t2"]),
		subagentsByPane: new Map([["w1:p1-left", nine]]),
		machine: machineIdentity({ host: "dev-mac.local" }),
	});
	const t = (e) => [e.paneId, e.tokens.overlook_rank, e.state, e.tokens.overlook_space, e.tokens.overlook_state, e.tokens.overlook_row];
	assert.deepEqual(projected.map(t), [
		["w1:p1-left", "0:dev-mac.local:000001", "idle", "alpha", "○", "[1] main › pi"],
		["w1:p1-right", "0:dev-mac.local:000002", "idle", null, "\u200b  ○", "[1] main › pi"],
		["w1:p2", "0:dev-mac.local:000003", "done", null, "\u200b  ✓", "review · pi"],
		["w3:p1", "0:dev-mac.local:000004", "blocked", "beta", "!", "api · claude"],
		["w3:p2", "0:dev-mac.local:000005", "working", null, "\u200b  ●", "worker · pi"],
	]);
	const withSibling = projectSidebarEntries(snapshot, { siblingRunningTabs: new Set(["w1:t1"]) });
	assert.equal(withSibling[0].tokens.overlook_state, "▸");
	assert.equal(withSibling[1].tokens.overlook_state, "\u200b  ▸");
	assert.equal(projected[0].tokens.overlook_sub_1, "\u200b  └ helper-1 (scout)");
	assert.equal(projected[0].tokens.overlook_sub_7, "\u200b  └ helper-7 (scout)");
	assert.equal(projected[0].tokens.overlook_sub_8, "\u200b  └ +2 more running");
	assert.equal(projected[1].tokens.overlook_sub_1, null);
});

test("machine identity: session from the socket path, SSH bridge detection by user and session, host-keyed identity", () => {
	assert.equal(sessionFromSocketPath("/home/sam/.config/herdr/herdr.sock"), "default");
	assert.equal(sessionFromSocketPath("/home/sam/.config/herdr/sessions/agents/herdr.sock"), "agents");
	assert.equal(sessionFromSocketPath("/tmp/custom/api.sock"), "default");

	const ps = [
		"  1001 /home/agent/.local/bin/herdr server",
		"  1001 /home/agent/.local/bin/herdr remote-client-bridge --idle-timeout-v1",
		"  1002 herdr --session agents remote-client-bridge",
		"  1001 herdr --session build remote-client-bridge",
		"  1001 grep remote-client-bridge",
		"",
	];
	assert.equal(remoteBridgeAttached(ps, 1001, "default"), true, "default-session bridge");
	assert.equal(remoteBridgeAttached(ps, 1001, "build"), true, "named-session bridge");
	assert.equal(remoteBridgeAttached(ps, 1001, "agents"), false, "another user's bridge never matches");
	assert.equal(remoteBridgeAttached(ps, 1002, "default"), false, "a named-session bridge is not the default session");
	assert.equal(remoteBridgeAttached(["  1001 /bin/zsh", "  1001 herdr server"], 1001, "default"), false, "no bridge: Local");
	// The client machine's own SSH transport to a saved machine names the bridge too; it is not a bridge into this host.
	const clientSide = [
		"  1001 ssh -C -F /tmp/herdr-ssh/config -o BatchMode=yes -T remote-srv printf '\\012%s\\012' 'herdr-remote-output-ready:1'\\012exec /home/agent/.local/bin/herdr remote-client-bridge --idle-timeout-v1",
		"  1001 ssh -T box exec herdr --session agents remote-client-bridge",
	];
	assert.equal(remoteBridgeAttached(clientSide, 1001, "default"), false, "client-side ssh, default session");
	assert.equal(remoteBridgeAttached(clientSide, 1001, "agents"), false, "client-side ssh, named session");

	assert.deepEqual(machineIdentity({ host: "Remote-Srv.lan", instanceId: "0a1b2c3d" }), {
		remote: false,
		hostKey: "remote-srv.lan~0a1b2c3d",
		shortHost: "Remote-Srv",
	});
	assert.equal(machineIdentity({ host: "box", instanceId: "0a1b2c3d", session: "agents", remote: true }).hostKey, "box~0a1b2c3d/agents");
});

test("readInstanceId writes a random id once and reuses it; an invalid file is replaced", () => {
	const dir = mkdtempSync(join(tmpdir(), "ovid-"));
	try {
		const paths = resolvePaths({ HOME: dir, HERDR_CONFIG_PATH: join(dir, "herdr", "config.toml") });
		const id = readInstanceId(paths);
		assert.match(id, /^[0-9a-f]{8}$/);
		assert.equal(readInstanceId(paths), id);
		assert.equal(readFileSync(paths.instanceIdPath, "utf8"), `${id}\n`);
		writeFileSync(paths.instanceIdPath, "garbage\n");
		const replaced = readInstanceId(paths);
		assert.match(replaced, /^[0-9a-f]{8}$/);
		assert.equal(readInstanceId(paths), replaced);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("formatSpaceHeader prefixes the host on remote servers only, unless the Space already names it", () => {
	const remote = machineIdentity({ host: "remote-srv.lan", remote: true });
	const local = machineIdentity({ host: "dev-mac.local" });
	assert.equal(formatSpaceHeader("alpha", local), "alpha");
	assert.equal(formatSpaceHeader("", local), "");
	assert.equal(formatSpaceHeader("alpha", remote), "remote-srv · alpha");
	assert.equal(formatSpaceHeader("  ", remote), "remote-srv");
	assert.equal(formatSpaceHeader("REMOTE-SRV · alpha", remote), "REMOTE-SRV · alpha");
	// A Space merely named after the host still gets the prefix.
	assert.equal(formatSpaceHeader("remote-srv", remote), "remote-srv · remote-srv");
	assert.equal(formatSpaceHeader("[2] remote-srv › api", remote), "remote-srv · [2] remote-srv › api");
});

/**
 * Herdr 0.9.5's multi-machine Agents list (client/shell/aggregate_navigation.rs + agent_view_eval.rs): every
 * connected machine's rows, flattened in endpoint order, stable-sorted by the active machine's view sort, a bytewise
 * string compare on `$overlook_rank`.
 */
function herdrAggregateOrder(endpoints) {
	const rows = endpoints.flatMap((ep) => ep.entries.map((e) => ({ machine: ep.label, rank: e.tokens.overlook_rank, space: e.tokens.overlook_space, pane: e.paneId })));
	return rows.sort((a, b) => Buffer.compare(Buffer.from(a.rank), Buffer.from(b.rank)));
}

test("multi-machine window: Local rows first, each machine contiguous, remote Space headers name the host", () => {
	const machineSnapshot = (spaces) => ({
		workspaces: spaces.map(([id, label]) => ({ workspace_id: id, label })),
		tabs: spaces.flatMap(([id, , tabs]) => Array.from({ length: tabs }, (_, i) => ({ tab_id: `${id}:t${i + 1}`, workspace_id: id, label: `tab${i + 1}` }))),
		panes: spaces.flatMap(([id, , tabs]) => Array.from({ length: tabs }, (_, i) => ({ pane_id: `${id}:p${i + 1}`, tab_id: `${id}:t${i + 1}` }))),
		agents: spaces.flatMap(([id, , tabs]) =>
			Array.from({ length: tabs }, (_, i) => ({ pane_id: `${id}:p${i + 1}`, workspace_id: id, tab_id: `${id}:t${i + 1}`, agent: "pi", agent_status: "idle" })),
		),
	});
	// Same workspace/pane ids and overlapping indices on every machine, as on real servers.
	const local = machineSnapshot([["w1", "web", 3], ["w2", "notes", 1]]);
	const worker = machineSnapshot([["w1", "factory", 2], ["w2", "reviews", 2]]);
	const build = machineSnapshot([["w1", "ci", 2]]);
	const endpoints = [
		{ label: "Local", entries: projectSidebarEntries(local, { machine: machineIdentity({ host: "dev-mac.local", instanceId: "ffffffff" }) }) },
		{ label: "worker", entries: projectSidebarEntries(worker, { machine: machineIdentity({ host: "worker-box", instanceId: "11111111", remote: true }) }) },
		{ label: "build", entries: projectSidebarEntries(build, { machine: machineIdentity({ host: "build-box", instanceId: "22222222", remote: true }) }) },
	];
	const order = herdrAggregateOrder(endpoints);
	assert.deepEqual(
		order.map((r) => `${r.machine} ${r.pane}${r.space ? ` [${r.space}]` : ""}`),
		[
			"Local w1:p1 [web]",
			"Local w1:p2",
			"Local w1:p3",
			"Local w2:p1 [notes]",
			"build w1:p1 [build-box · ci]",
			"build w1:p2",
			"worker w1:p1 [worker-box · factory]",
			"worker w1:p2",
			"worker w2:p1 [worker-box · reviews]",
			"worker w2:p2",
		],
	);
	// Whichever machine is listed first by the client, the Local block still leads.
	const reversed = herdrAggregateOrder([...endpoints].reverse());
	assert.deepEqual(reversed.map((r) => r.machine), order.map((r) => r.machine));

	// Two remote servers with the same stock hostname still never interleave.
	const twins = [
		{ label: "Local", entries: projectSidebarEntries(build, { machine: machineIdentity({ host: "dev-mac.local", instanceId: "ffffffff" }) }) },
		{ label: "pi-a", entries: projectSidebarEntries(worker, { machine: machineIdentity({ host: "ubuntu", instanceId: "aaaaaaaa", remote: true }) }) },
		{ label: "pi-b", entries: projectSidebarEntries(worker, { machine: machineIdentity({ host: "ubuntu", instanceId: "bbbbbbbb", remote: true }) }) },
	];
	assert.deepEqual(
		herdrAggregateOrder(twins).map((r) => r.machine),
		["Local", "Local", "pi-a", "pi-a", "pi-a", "pi-a", "pi-b", "pi-b", "pi-b", "pi-b"],
	);
});

test("config block round-trips exact bytes, refuses foreign or damaged tables, and keeps runtime state apart from backups", () => {
	const paths = resolvePaths({ HOME: "/home/sam" });
	assert.notEqual(paths.runtimeDir, paths.stateDir);
	assert.ok(!paths.backupsDir.startsWith(paths.runtimeDir));

	const inputs = [
		"",
		"\n",
		"  \n",
		"\t\r\n",
		"onboarding = false",
		"onboarding = false\n",
		"onboarding = false\n\n\n",
		'onboarding = false\r\n# mentions [ui.sidebar.agents]\r\n[ui]\r\nwindow_title = "[ui.sidebar.agents]"\r\n',
	];
	for (const original of inputs) {
		assert.equal(hasForeignSidebarTable(original), false);
		const applied = applyConfigBlock(original);
		assert.ok(applied.changed && applied.text.includes(BLOCK_START));
		assert.equal(applyConfigBlock(applied.text).changed, false);
		assert.equal(removeConfigBlock(applied.text).text, original, JSON.stringify(original));
	}
	// Edits the user made around the block survive removal.
	const applied = applyConfigBlock("a = 1\n").text;
	assert.equal(removeConfigBlock(`# top\n${applied}`).text, "# top\na = 1\n");

	assert.throws(() => applyConfigBlock("[ui.sidebar.agents]\nrow_gap = 1\n"), /outside herdr-overlook's managed block/);
	assert.throws(() => applyConfigBlock("[ui.sidebar.agents.rows_by_agent]\n"), /outside herdr-overlook's managed block/);
	assert.throws(() => applyConfigBlock("[ui]\nsidebar.agents.row_gap = 1\n"), /outside herdr-overlook's managed block/);
	// Another tool's fence is just a foreign table here.
	assert.throws(
		() => applyConfigBlock("# >>> other-plugin >>>\n[ui.sidebar.agents]\nrow_gap = 0\n# <<< other-plugin <<<\n"),
		/outside herdr-overlook's managed block/,
	);
	assert.throws(() => applyConfigBlock(`a = 1\n${BLOCK_START}\n`), /damaged/);
});
