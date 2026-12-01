import assert from "node:assert/strict";
import { test } from "node:test";
import {
	applyConfigBlock,
	BLOCK_START,
	formatAgentRowLabel,
	hasForeignSidebarTable,
	isForegroundCommandRunning,
	projectSidebarEntries,
	removeConfigBlock,
	resolvePaths,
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
	});
	const t = (e) => [e.paneId, e.tokens.overlook_rank, e.state, e.tokens.overlook_space, e.tokens.overlook_state, e.tokens.overlook_row];
	assert.deepEqual(projected.map(t), [
		["w1:p1-left", "000001", "idle", "alpha", "○", "[1] main › pi"],
		["w1:p1-right", "000002", "idle", null, "\u200b  ○", "[1] main › pi"],
		["w1:p2", "000003", "done", null, "\u200b  ✓", "review · pi"],
		["w3:p1", "000004", "blocked", "beta", "!", "api · claude"],
		["w3:p2", "000005", "working", null, "\u200b  ●", "worker · pi"],
	]);
	const withSibling = projectSidebarEntries(snapshot, { siblingRunningTabs: new Set(["w1:t1"]) });
	assert.equal(withSibling[0].tokens.overlook_state, "▸");
	assert.equal(withSibling[1].tokens.overlook_state, "\u200b  ▸");
	assert.equal(projected[0].tokens.overlook_sub_1, "\u200b  └ helper-1 (scout)");
	assert.equal(projected[0].tokens.overlook_sub_7, "\u200b  └ helper-7 (scout)");
	assert.equal(projected[0].tokens.overlook_sub_8, "\u200b  └ +2 more running");
	assert.equal(projected[1].tokens.overlook_sub_1, null);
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
