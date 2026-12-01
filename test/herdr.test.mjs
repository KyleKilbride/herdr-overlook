import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { SidebarReconciler } from "../lib/herdr.mjs";
import { resolvePaths, writeMode } from "../lib/sidebar.mjs";
import { startFakeHerdr } from "./fake-herdr.mjs";

// Short /tmp path: Unix socket paths are limited to ~104 bytes on macOS.
const root = mkdtempSync("/tmp/ovt-");
after(() => rmSync(root, { recursive: true, force: true }));

const agent = (pane_id, workspace_id, tab_id, agent_status, extra = {}) => ({ pane_id, workspace_id, tab_id, agent: "claude", agent_status, ...extra });

test("SidebarReconciler publishes ranked tokens, sorts the view on $overlook_rank, and clears tokens when an agent exits", async () => {
	const env = { HOME: join(root, "home"), HERDR_CONFIG_PATH: join(root, "cfg", "config.toml"), HERDR_SOCKET_PATH: join(root, "h1.sock") };
	const paths = resolvePaths(env);
	writeMode(paths, "tree");
	const snapshot = {
		workspaces: [
			{ workspace_id: "w1", label: "alpha" },
			{ workspace_id: "w2", label: "beta" },
		],
		tabs: [
			{ tab_id: "w1:t1", workspace_id: "w1", label: "api" },
			{ tab_id: "w2:t1", workspace_id: "w2", label: "web" },
		],
		panes: [
			{ pane_id: "w1:p1", tab_id: "w1:t1" },
			{ pane_id: "w1:p2", tab_id: "w1:t1" },
			{ pane_id: "w2:p1", tab_id: "w2:t1" },
		],
		agents: [agent("w2:p1", "w2", "w2:t1", "working"), agent("w1:p1", "w1", "w1:t1", "idle")],
	};
	const herdr = await startFakeHerdr(paths.socketPath, {
		snapshot,
		// The idle agent's split sibling runs a command: ▸.
		processInfo: { "w1:p2": { shell_pid: 10, foreground_processes: [{ pid: 11, name: "node", argv: ["node", "build.js"] }] } },
	});
	try {
		let ps = ["  501 herdr server"];
		let psScans = 0;
		let clock = 1_000_000;
		const reconciler = new SidebarReconciler(paths, {
			host: "Box.lan",
			instanceId: "0a1b2c3d",
			uid: 501,
			listProcessArgs: () => (psScans++, ps),
			now: () => clock,
		});
		assert.deepEqual(await reconciler.reconcileOnce(true), ["w1:p1", "w2:p1"]);

		const reports = new Map(herdr.callsOf("pane.report_metadata").map((p) => [p.pane_id, p]));
		assert.equal(reports.get("w1:p1").source, "herdr-overlook");
		assert.equal(reports.get("w1:p1").tokens.overlook_rank, "0:box.lan~0a1b2c3d:000001");
		assert.equal(reports.get("w1:p1").tokens.overlook_space, "alpha");
		assert.equal(reports.get("w1:p1").tokens.overlook_state, "▸");
		assert.equal(reports.get("w2:p1").tokens.overlook_rank, "0:box.lan~0a1b2c3d:000002");
		assert.equal(reports.get("w2:p1").tokens.overlook_state, "●");
		assert.deepEqual(herdr.callsOf("agent.view.set"), [
			{ source: "herdr-overlook", label: "spaces", sort: [{ field: { token: "overlook_rank" }, order: "asc" }] },
		]);

		// Nothing changed: no writes, and the view is only re-asserted every 10 s.
		herdr.reset();
		await reconciler.reconcileOnce();
		assert.deepEqual(herdr.callsOf("pane.report_metadata"), []);
		assert.deepEqual(herdr.callsOf("agent.view.set"), []);

		// The claude in w2:p1 exits but its pane stays open: its tokens are cleared.
		herdr.state.snapshot = { ...snapshot, agents: [snapshot.agents[1]] };
		herdr.reset();
		assert.deepEqual(await reconciler.reconcileOnce(), ["w1:p1"]);
		const cleared = herdr.callsOf("pane.report_metadata").find((p) => p.pane_id === "w2:p1");
		assert.ok(cleared && Object.values(cleared.tokens).every((v) => v === null), "all overlook tokens nulled");
		// w1:p1 is now the only agent; its rank and header don't change.
		assert.equal(herdr.callsOf("pane.report_metadata").some((p) => p.pane_id === "w1:p1"), false);

		// A saved-machine client attaches over SSH: once the cached check expires, rows move to the remote namespace and
		// the Space header names the host. Within the cache window no extra ps scan runs.
		ps = [...ps, "  501 /usr/local/bin/herdr remote-client-bridge --idle-timeout-v1"];
		const scansBefore = psScans;
		herdr.reset();
		await reconciler.reconcileOnce();
		assert.equal(psScans, scansBefore, "ps reused within the recheck window");
		assert.deepEqual(herdr.callsOf("pane.report_metadata"), []);
		clock += 5_000;
		herdr.reset();
		await reconciler.reconcileOnce();
		const remote = herdr.callsOf("pane.report_metadata").find((p) => p.pane_id === "w1:p1").tokens;
		assert.equal(remote.overlook_rank, "1:box.lan~0a1b2c3d:000001");
		assert.equal(remote.overlook_space, "Box · alpha");
	} finally {
		await herdr.close();
	}
});

test("SidebarReconciler stands down outside tree mode and clears what it published", async () => {
	const env = { HOME: join(root, "home"), HERDR_CONFIG_PATH: join(root, "cfg2", "config.toml"), HERDR_SOCKET_PATH: join(root, "h2.sock") };
	const paths = resolvePaths(env);
	writeMode(paths, "tree");
	const herdr = await startFakeHerdr(paths.socketPath, {
		snapshot: {
			workspaces: [{ workspace_id: "w1", label: "alpha" }],
			tabs: [{ tab_id: "w1:t1", workspace_id: "w1", label: "api" }],
			panes: [{ pane_id: "w1:p1", tab_id: "w1:t1" }],
			agents: [agent("w1:p1", "w1", "w1:t1", "idle")],
		},
	});
	try {
		const reconciler = new SidebarReconciler(paths);
		await reconciler.reconcileOnce(true);
		writeMode(paths, "native");
		herdr.reset();
		assert.deepEqual(await reconciler.reconcileOnce(), []);
		assert.deepEqual(herdr.callsOf("agent.view.clear"), [{ source: "herdr-overlook" }]);
		const clears = herdr.callsOf("pane.report_metadata");
		assert.ok(clears.length > 0 && clears.every((p) => Object.values(p.tokens).every((v) => v === null)));
	} finally {
		await herdr.close();
	}
});
