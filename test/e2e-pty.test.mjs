// End to end in a real Herdr: an isolated server driven through a pseudo-terminal, read off its screen.
// Everything lives under one /tmp directory (HOME, every XDG dir, Herdr config, Claude and Pi dirs, PATH), so nothing
// in the user's home is read or written. Skipped where herdr 0.9.5+ or python3's pty module isn't available.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { herdrRpc } from "../lib/herdr.mjs";
import { sessionDirName } from "../lib/bridged-pi.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
const which = (cmd) => spawnSync("/bin/sh", ["-c", `command -v ${cmd}`], { encoding: "utf8" }).stdout.trim() || undefined;
const herdrPath = which("herdr");
const herdrVersion = herdrPath && /(\d+)\.(\d+)\.(\d+)/.exec(spawnSync(herdrPath, ["--version"], { encoding: "utf8" }).stdout ?? "");
const herdrOk = herdrVersion && (Number(herdrVersion[1]) > 0 || Number(herdrVersion[2]) > 9 || (Number(herdrVersion[2]) === 9 && Number(herdrVersion[3]) >= 5));
const ptyOk = spawnSync("python3", ["-c", "import pty, fcntl, termios"], { stdio: "ignore" }).status === 0;
const skip = !herdrOk ? "needs herdr 0.9.5+ on PATH" : !ptyOk ? "needs python3 with pty" : false;

class Pty {
	static async start(env, cwd) {
		const child = spawn("python3", ["-u", join(repo, "test", "pty-bridge.py")], { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
		const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
		const first = await lines.next();
		assert.ok(!first.done && JSON.parse(first.value).ready, "pty bridge started");
		return Object.assign(new Pty(), { child, lines });
	}
	async request(payload) {
		this.child.stdin.write(`${JSON.stringify(payload)}\n`);
		const next = await this.lines.next();
		return next.done ? {} : JSON.parse(next.value);
	}
	/** The left sidebar column of every screen row. */
	async sidebar() {
		const { lines = [] } = await this.request({ op: "dump", width: 40 });
		return lines.map((l) => (l.split("│")[0] ?? "").trimEnd());
	}
	click(row, col) {
		return this.request({ op: "click", row, col });
	}
	async stop() {
		await this.request({ op: "quit" }).catch(() => {});
		this.child.kill("SIGTERM");
	}
}

/** Rows of the Agents panel (below its `agents` header), trimmed, blank rows dropped. */
function agentRows(sidebar) {
	const start = sidebar.findIndex((l) => l.trim().startsWith("agents"));
	return start < 0 ? [] : sidebar.slice(start + 1).map((l) => l.trim()).filter((l) => l && l !== "«");
}

async function waitFor(read, ok, label, timeoutMs = 15_000) {
	const deadline = Date.now() + timeoutMs;
	let last;
	while (Date.now() < deadline) {
		last = await read();
		if (ok(last)) return last;
		await new Promise((r) => setTimeout(r, 150));
	}
	assert.fail(`timed out waiting for ${label}; last value:\n${JSON.stringify(last, null, 2)}`);
}

test("isolated Herdr: live enable, Space -> Tab tree across moves, five states, Pi and Claude subagent rows, bridged Pi, toggle, byte-exact disable", { skip, timeout: 240_000 }, async () => {
	const root = realpathSync(mkdtempSync("/tmp/ovx-"));
	const home = join(root, "home");
	const bin = join(root, "bin");
	const cfgDir = join(root, "config", "herdr");
	const cfgPath = join(cfgDir, "config.toml");
	const sock = join(cfgDir, "herdr.sock");
	const piSessions = join(home, ".pi", "agent", "sessions");
	const proj = join(root, "proj");
	for (const dir of [home, bin, cfgDir, proj, join(root, "bridge")]) mkdirSync(dir, { recursive: true });
	symlinkSync(herdrPath, join(bin, "herdr"));
	symlinkSync(process.execPath, join(bin, "node"));
	// Agent stand-ins run as `pi` / `claude` so Herdr sees those process names.
	symlinkSync(process.execPath, join(bin, "pi"));
	symlinkSync(process.execPath, join(bin, "claude"));
	const bridgeClaude = join(root, "bridge", "claude"); // the bridge's Claude Code child
	symlinkSync("/bin/sleep", bridgeClaude);

	// CRLF, trailing blank lines and an unknown key Herdr already warns about: disable must give these bytes back.
	const original = ["onboarding = false", "bogus_key = 1", "", "[terminal]", 'shell_mode = "non_login"', 'default_shell = "/bin/sh"', "", "[ui]", "prompt_new_tab_name = false", "sidebar_width = 36", "", "[ui.toast]", 'delivery = "off"', "", ""].join("\r\n");
	writeFileSync(cfgPath, original);

	const env = {
		HOME: home,
		USER: process.env.USER ?? "e2e",
		LANG: "en_US.UTF-8",
		TERM: "xterm-256color",
		PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
		XDG_CONFIG_HOME: join(root, "config"),
		XDG_STATE_HOME: join(root, "state"),
		XDG_DATA_HOME: join(root, "data"),
		XDG_CACHE_HOME: join(root, "cache"),
		HERDR_CONFIG_PATH: cfgPath,
		CLAUDE_CONFIG_DIR: join(home, ".claude"),
		PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
		E2E_BRIDGE_CLAUDE: bridgeClaude,
	};
	const herdr = (...args) => {
		const r = spawnSync("herdr", args, { env, encoding: "utf8" });
		assert.equal(r.status, 0, `herdr ${args.join(" ")}: ${r.stderr || r.stdout}`);
		return r.stdout;
	};
	const firstId = (out, key) => new RegExp(`"${key}":"([^"]+)"`).exec(out)?.[1];
	const overlook = (cmd) => spawnSync(process.execPath, [join(repo, "bin", "herdr-overlook.mjs"), cmd], { env, encoding: "utf8" }).stdout;
	const snapshot = async () => {
		const r = await herdrRpc(sock, "session.snapshot", {});
		return r.snapshot ?? r;
	};
	const agentRun = (pane, args) => herdr("pane", "run", pane, `pi '${join(repo, "test", "e2e-agent.cjs")}' ${args}`);
	const claudeRun = (pane, args) => herdr("pane", "run", pane, `claude '${join(repo, "test", "e2e-agent.cjs")}' claude ${args}`);
	const piSession = (name) => join(piSessions, sessionDirName(proj), `${name}.jsonl`);

	let pty;
	try {
		pty = await Pty.start(env, proj);
		await waitFor(async () => existsSync(sock) && (await herdrRpc(sock, "ping", {}).then(() => true, () => false)), Boolean, "herdr server");
		const rows = async () => agentRows(await pty.sidebar());

		// Installing changes nothing.
		herdr("plugin", "link", repo);
		herdr("tab", "create", "--label", "noop", "--no-focus"); // fires the pane.created hook
		await new Promise((r) => setTimeout(r, 1500));
		assert.equal(readFileSync(cfgPath, "utf8"), original);
		assert.match(overlook("status"), /view mode: off[\s\S]*daemon: stopped/);

		// Layout. alpha: pi (+ helper, + split claude), claude (+ Task subagent), blocked pi, idle claude + terminal.
		// beta: working pi, done pi, bridged pi. Herdr 0.9.5 takes Claude's state from its screen (its hook reports only
		// the session), so states are driven through Pi's reported lifecycle; the sidebar maps them the same for any agent.
		herdr("workspace", "rename", "w1", "alpha");
		herdr("tab", "rename", "w1:t1", "t-pi");
		herdr("tab", "rename", "w1:t2", "t-claude");
		const splitClaude = firstId(herdr("pane", "split", "--pane", "w1:p1", "--direction", "right", "--no-focus"), "pane_id");
		const claudePane = "w1:p2"; // root pane of the tab the noop pane.created step opened
		const blockedPane = firstId(herdr("tab", "create", "--workspace", "w1", "--label", "t-block", "--no-focus"), "pane_id");
		const termTabPane = firstId(herdr("tab", "create", "--workspace", "w1", "--label", "t-term", "--no-focus"), "pane_id");
		const termPane = firstId(herdr("pane", "split", "--pane", termTabPane, "--direction", "right", "--no-focus"), "pane_id");
		const beta = herdr("workspace", "create", "--label", "beta", "--no-focus");
		const betaId = firstId(beta, "workspace_id");
		const workPane = firstId(beta, "pane_id");
		herdr("tab", "rename", `${betaId}:t1`, "t-work");
		const donePane = firstId(herdr("tab", "create", "--workspace", betaId, "--label", "t-done", "--no-focus"), "pane_id");
		const bridgedPane = firstId(herdr("tab", "create", "--workspace", betaId, "--label", "t-bridged", "--no-focus"), "pane_id");
		await new Promise((r) => setTimeout(r, 1500)); // shells ready

		agentRun("w1:p1", `pi '${piSession("main")}' idle helper:e2e-scout:12`);
		claudeRun(splitClaude, "split-claude idle");
		claudeRun(claudePane, "claude-1 idle 'sub:Map routes:12'");
		agentRun(blockedPane, `pi '${piSession("blocked")}' blocked`);
		agentRun(donePane, `pi '${piSession("done")}' done`);
		claudeRun(termTabPane, "claude-3 idle");
		agentRun(workPane, `pi '${piSession("work")}' working`);

		// Enable: live, no restart, backup of the original bytes.
		herdr("plugin", "action", "invoke", "enable", "--plugin", "herdr-overlook");
		await waitFor(() => Promise.resolve(overlook("status")), (s) => /view mode: tree[\s\S]*daemon: running/.test(s), "daemon running");
		assert.equal(readFileSync(join(cfgDir, "herdr-overlook", "backups", "config.toml.before-overlook"), "utf8"), original);

		const tree = await waitFor(rows, (r) => r.includes("beta") && r.some((l) => l.includes("t-claude")), "structured tree");
		assert.equal(tree.filter((l) => l === "alpha").length, 1, "one alpha header");
		assert.equal(tree.filter((l) => l === "beta").length, 1, "one beta header");
		assert.ok(tree.indexOf("alpha") < tree.indexOf("beta"));

		// Five states. ▸ needs a command running in the sibling terminal of the idle claude in t-term.
		herdr("pane", "run", termPane, "sleep 20");
		const states = await waitFor(
			rows,
			(r) => ["! · t-block · pi", "✓ · t-done · pi", "● · t-work · pi", "▸ · t-term · claude", "○ · t-pi · claude"].every((s) => r.includes(s)),
			"!, ✓, ●, ▸ and ○",
		);
		assert.ok(!states.some((l) => l.includes("· ·")), "no double middots");
		herdr("pane", "close", termPane);
		await waitFor(rows, (r) => r.includes("○ · t-term · claude"), "▸ back to ○ when the sibling pane closes");

		// Subagent rows: a stock pi-subagents background helper and a Claude Task subagent.
		const withSubs = await waitFor(rows, (r) => r.includes("└ e2e-scout (scout)") && r.includes("└ Map routes (Explore)"), "subagent rows");
		assert.ok(withSubs.indexOf("└ e2e-scout (scout)") === withSubs.indexOf("○ · t-pi · pi") + 1, "helper sits under its parent");

		// Clicking a subagent row focuses its parent's pane.
		herdr("tab", "focus", "w1:t2");
		const screen = await pty.sidebar();
		const row = screen.findIndex((l) => l.includes("└ e2e-scout"));
		await pty.click(row + 1, 10);
		await waitFor(snapshot, (s) => s.focused_pane_id === "w1:p1", "click on └ e2e-scout focuses w1:p1");

		await waitFor(rows, (r) => !r.some((l) => l.includes("└ e2e-scout")) && !r.some((l) => l.includes("└ Map routes")), "rows collapse when finished", 30_000);

		// Moves keep one header per Space above its own agents.
		const order = (r) => r.filter((l) => l === "alpha" || l === "beta" || /^. · /.test(l));
		const before = order(await rows());
		await herdrRpc(sock, "pane.swap", { source_pane_id: "w1:p1", target_pane_id: splitClaude });
		const swapped = order(await waitFor(rows, (r) => order(r).join() !== before.join(), "pane.swap reorder"));
		assert.ok(swapped.indexOf("○ · t-pi · claude") < swapped.indexOf("○ · t-pi · pi"), "split claude now first in t-pi");
		assert.equal(swapped[0], "alpha");
		await herdrRpc(sock, "tab.move", { tab_id: "w1:t3", insert_index: 0 });
		const moved = order(await waitFor(rows, (r) => order(r)[1]?.includes("t-block"), "tab.move"));
		assert.equal(moved[0], "alpha");
		await herdrRpc(sock, "workspace.move", { workspace_id: betaId, insert_index: 0 });
		const wsMoved = order(await waitFor(rows, (r) => order(r)[0] === "beta", "workspace.move"));
		assert.equal(wsMoved.filter((l) => l === "alpha").length, 1);
		assert.equal(wsMoved.filter((l) => l === "beta").length, 1);

		// Bridged Pi: the provider's claude child takes the pane over in Herdr; the sidebar keeps it Pi.
		herdr("pane", "run", bridgedPane, `node -e 'require("child_process").spawn("pi", ["${join(repo, "test", "e2e-agent.cjs")}", "bridged", "${piSession("bridged")}", "30", "60"], { stdio: "inherit" })'`);
		await waitFor(snapshot, (s) => s.agents.some((a) => a.pane_id === bridgedPane && a.agent === "claude"), "Herdr hands the bridged pane to claude");
		await waitFor(rows, (r) => r.includes("● · t-bridged · pi") && r.includes("└ bridge-scout (scout)"), "bridged Pi working, with its helper row").catch(async (error) => {
			const read = await herdrRpc(sock, "pane.read", { pane_id: bridgedPane, source: "detection", lines: 60 });
			const info = await herdrRpc(sock, "pane.process_info", { pane_id: bridgedPane });
			const pane = (await snapshot()).agents.find((a) => a.pane_id === bridgedPane);
			console.error(`bridged pane ${bridgedPane}\nscreen: ${JSON.stringify(read.read?.text)}\nprocesses: ${JSON.stringify(info.process_info ?? info)}\nherdr: ${JSON.stringify(pane)}`);
			throw error;
		});
		herdr("tab", "focus", "w1:t2"); // look elsewhere while it finishes
		await waitFor(rows, (r) => r.includes("✓ · t-bridged · pi"), "bridged Pi done (unread)", 40_000);
		// Herdr meanwhile names the pane claude, or pi holding the bridge's session; either way it isn't Pi's session.
		assert.notEqual((await snapshot()).agents.find((a) => a.pane_id === bridgedPane).agent_session?.source, "herdr:pi");

		// Toggle to Herdr's native panel and back.
		herdr("plugin", "action", "invoke", "toggle", "--plugin", "herdr-overlook");
		await waitFor(pty.sidebar.bind(pty), (s) => s.some((l) => /agents\s+grouped/.test(l)), "native panel");
		assert.ok(!readFileSync(cfgPath, "utf8").includes("herdr-overlook"));
		herdr("plugin", "action", "invoke", "toggle", "--plugin", "herdr-overlook");
		await waitFor(pty.sidebar.bind(pty), (s) => s.some((l) => /agents\s+spaces/.test(l)), "structured tree again");

		// Disable gives back the exact original bytes, warning and all.
		herdr("plugin", "action", "invoke", "disable", "--plugin", "herdr-overlook");
		await waitFor(() => Promise.resolve(overlook("status")), (s) => /view mode: off[\s\S]*daemon: stopped/.test(s), "disabled");
		assert.equal(readFileSync(cfgPath, "utf8"), original);
		await waitFor(pty.sidebar.bind(pty), (s) => s.some((l) => /agents\s+grouped/.test(l)), "native panel after disable");
	} finally {
		await pty?.stop();
		spawnSync("herdr", ["server", "stop"], { env, stdio: "ignore" });
		await new Promise((r) => setTimeout(r, 500));
		rmSync(root, { recursive: true, force: true });
	}
});
