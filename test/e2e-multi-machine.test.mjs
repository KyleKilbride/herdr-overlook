// End to end in a real multi-machine Herdr window: an isolated Local client + server driven through a pseudo-terminal,
// plus a saved SSH machine. The machine's `ssh` is a stand-in on the isolated PATH that runs Herdr's remote commands on
// this host under a second isolated HOME, so Herdr attaches exactly as over SSH (`herdr --session <s>
// remote-client-bridge` on the "remote" side) without touching ~/.ssh or any real host. Both servers run this checkout.
// Skipped where herdr 0.9.5+ or python3's pty module isn't available.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { herdrRpc } from "../lib/herdr.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
const which = (cmd) => spawnSync("/bin/sh", ["-c", `command -v ${cmd}`], { encoding: "utf8" }).stdout.trim() || undefined;
const herdrPath = which("herdr");
const herdrVersion = herdrPath && /(\d+)\.(\d+)\.(\d+)/.exec(spawnSync(herdrPath, ["--version"], { encoding: "utf8" }).stdout ?? "");
const herdrOk = herdrVersion && (Number(herdrVersion[1]) > 0 || Number(herdrVersion[2]) > 9 || (Number(herdrVersion[2]) === 9 && Number(herdrVersion[3]) >= 5));
const ptyOk = spawnSync("python3", ["-c", "import pty, fcntl, termios"], { stdio: "ignore" }).status === 0;
const skip = !herdrOk ? "needs herdr 0.9.5+ on PATH" : !ptyOk ? "needs python3 with pty" : false;

async function startPty(env, cwd) {
	const child = spawn("python3", ["-u", join(repo, "test", "pty-bridge.py")], { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
	const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	const first = await lines.next();
	assert.ok(!first.done && JSON.parse(first.value).ready, "pty bridge started");
	const request = async (payload) => {
		child.stdin.write(`${JSON.stringify(payload)}\n`);
		const next = await lines.next();
		return next.done ? {} : JSON.parse(next.value);
	};
	return {
		sidebar: async () => ((await request({ op: "dump", width: 44 })).lines ?? []).map((l) => (l.split("│")[0] ?? "").trimEnd()),
		click: (row, col) => request({ op: "click", row, col }),
		stop: async () => {
			await request({ op: "quit" }).catch(() => {});
			child.kill("SIGTERM");
		},
	};
}

/** Rows of the Agents panel (below its `agents` header), trimmed, blank rows dropped. */
function agentRows(sidebar) {
	const start = sidebar.findIndex((l) => l.trim().startsWith("agents"));
	return start < 0 ? [] : sidebar.slice(start + 1).map((l) => l.trim()).filter((l) => l && l !== "«");
}

async function waitFor(read, ok, label, timeoutMs = 20_000) {
	const deadline = Date.now() + timeoutMs;
	let last;
	while (Date.now() < deadline) {
		last = await read();
		if (ok(last)) return last;
		await new Promise((r) => setTimeout(r, 200));
	}
	assert.fail(`timed out waiting for ${label}; last value:\n${JSON.stringify(last, null, 2)}`);
}

const CONFIG = ["onboarding = false", "", "[terminal]", 'shell_mode = "non_login"', 'default_shell = "/bin/sh"', "", "[ui]", "prompt_new_tab_name = false", "sidebar_width = 42", "", "[ui.toast]", 'delivery = "off"', "", "[remote]", "manage_ssh_config = false", ""].join("\n");

test("isolated multi-machine Herdr: Local rows first, the SSH machine's rows contiguous under host-named Space headers", { skip, timeout: 180_000 }, async () => {
	const root = realpathSync(mkdtempSync("/tmp/ovm-"));
	const bin = join(root, "bin");
	const proj = join(root, "proj");
	const isolated = (name) => {
		const base = join(root, name);
		mkdirSync(join(base, "config", "herdr"), { recursive: true });
		mkdirSync(join(base, "home"), { recursive: true });
		writeFileSync(join(base, "config", "herdr", "config.toml"), CONFIG);
		return {
			HOME: join(base, "home"),
			USER: process.env.USER ?? "e2e",
			LANG: "en_US.UTF-8",
			TERM: "xterm-256color",
			PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
			XDG_CONFIG_HOME: join(base, "config"),
			XDG_STATE_HOME: join(base, "state"),
			XDG_DATA_HOME: join(base, "data"),
			XDG_CACHE_HOME: join(base, "cache"),
			CLAUDE_CONFIG_DIR: join(base, "home", ".claude"),
			PI_CODING_AGENT_DIR: join(base, "home", ".pi", "agent"),
		};
	};
	for (const dir of [bin, proj]) mkdirSync(dir, { recursive: true });
	symlinkSync(herdrPath, join(bin, "herdr"));
	symlinkSync(process.execPath, join(bin, "node"));
	symlinkSync(process.execPath, join(bin, "pi"));

	const local = isolated("local");
	const remote = isolated("remote");
	const remoteSession = "ovremote";
	const remoteSock = join(remote.XDG_CONFIG_HOME, "herdr", "sessions", remoteSession, "herdr.sock");
	const localSock = join(local.XDG_CONFIG_HOME, "herdr", "herdr.sock");

	// `ssh [options] <host> <command…>` -> run <command…> here as the "remote" host would, under the remote HOME.
	const remoteEnv = Object.entries(remote).map(([k, v]) => `${k}='${v}'`).join(" ");
	const sshLog = join(root, "ssh.log");
	writeFileSync(
		join(bin, "ssh"),
		[
			"#!/bin/sh",
			`printf '%s\\n' "$*" >> '${sshLog}'`,
			"while [ $# -gt 0 ]; do",
			'  case "$1" in',
			"    -[bcDEeFIiJLlmOopQRSWw]) shift 2 ;;",
			"    -*) shift ;;",
			"    *) break ;;",
			"  esac",
			"done",
			"shift # host",
			`cd '${remote.HOME}' && exec env -i ${remoteEnv} /bin/sh -c "$*"`,
			"",
		].join("\n"),
	);
	chmodSync(join(bin, "ssh"), 0o755);

	const run = (env, args) => {
		const r = spawnSync("herdr", args, { env, encoding: "utf8", cwd: proj });
		assert.equal(r.status, 0, `herdr ${args.join(" ")}: ${r.stderr || r.stdout}`);
		return r.stdout;
	};
	const herdrL = (...args) => run(local, args);
	const herdrR = (...args) => run({ ...remote, HERDR_SESSION: remoteSession }, args);
	const firstId = (out, key) => new RegExp(`"${key}":"([^"]+)"`).exec(out)?.[1];
	const piIdle = (herdr, pane, name) => herdr("pane", "run", pane, `pi '${join(repo, "test", "e2e-agent.cjs")}' pi '${join(root, `${name}.jsonl`)}' idle`);
	// Two Spaces per machine with the same ids and overlapping indices, as on real servers.
	const layout = async (herdr, sock, [first, second]) => {
		// A client-started server opens with w1; a headless one opens empty.
		const snap = await herdrRpc(sock, "session.snapshot", {});
		if ((snap.snapshot ?? snap).workspaces.length === 0) herdr("workspace", "create", "--label", first, "--no-focus");
		herdr("workspace", "rename", "w1", first);
		herdr("tab", "rename", "w1:t1", `${first}-1`);
		const tab2 = firstId(herdr("tab", "create", "--workspace", "w1", "--label", `${first}-2`, "--no-focus"), "pane_id");
		const ws2 = herdr("workspace", "create", "--label", second, "--no-focus");
		herdr("tab", "rename", `${firstId(ws2, "workspace_id")}:t1`, `${second}-1`);
		await new Promise((r) => setTimeout(r, 1200)); // shells ready
		piIdle(herdr, "w1:p1", `${first}-1`);
		piIdle(herdr, tab2, `${first}-2`);
		piIdle(herdr, firstId(ws2, "pane_id"), `${second}-1`);
		await waitFor(() => herdrRpc(sock, "session.snapshot", {}).then((r) => (r.snapshot ?? r).agents.length), (n) => n === 3, "three agents");
		herdr("plugin", "link", repo);
		herdr("plugin", "action", "invoke", "enable", "--plugin", "herdr-overlook");
	};

	let pty;
	let remoteServer;
	try {
		// The SSH machine: its own Herdr server for session `ovremote`, running this checkout.
		remoteServer = spawn("herdr", ["--session", remoteSession, "server"], { env: remote, cwd: remote.HOME, stdio: "ignore", detached: true });
		await waitFor(() => existsSync(remoteSock) && herdrRpc(remoteSock, "ping", {}).then(() => true, () => false), Boolean, "remote server");
		await layout(herdrR, remoteSock, ["alpha", "gamma"]);

		// Local: client + server in a PTY, same Space name `alpha` as the remote.
		pty = await startPty(local, proj);
		await waitFor(() => existsSync(localSock) && herdrRpc(localSock, "ping", {}).then(() => true, () => false), Boolean, "local server");
		await layout(herdrL, localSock, ["alpha", "beta"]);
		const rows = async () => agentRows(await pty.sidebar());
		await waitFor(rows, (r) => r.includes("alpha") && r.includes("beta"), "Local tree before any machine is attached");

		// Attach the saved machine. Until then the remote server is not viewed over SSH and keeps plain headers.
		herdrL("machine", "add", "e2e-box", "--remote-session", remoteSession, "--label", "remote-box");

		const host = hostname().split(".")[0];
		const want = [
			"alpha",
			"○ · alpha-1 · pi",
			"○ · alpha-2 · pi",
			"beta",
			"○ · beta-1 · pi",
			`${host} · alpha`,
			"○ · alpha-1 · pi",
			"○ · alpha-2 · pi",
			`${host} · gamma`,
			"○ · gamma-1 · pi",
		];
		const tree = (r) => r.filter((l) => l.startsWith("○") || l === "alpha" || l === "beta" || l.startsWith(`${host} · `));
		await waitFor(rows, (r) => tree(r).join("\n") === want.join("\n"), "Local block, then the remote block under host-named headers", 40_000);
		// Herdr reached the remote side the way it does over SSH.
		assert.match(readFileSync(sshLog, "utf8"), new RegExp(`herdr --session ${remoteSession} remote-client-bridge`));

		// Select the remote machine: its own view now sorts the window, with the same order.
		const screen = await pty.sidebar();
		const gammaRow = screen.findIndex((l) => l.trim() === "gamma" || l.trim().endsWith(" gamma"));
		assert.ok(gammaRow >= 0, `remote workspace row in the spaces panel:\n${screen.join("\n")}`);
		const remoteSelected = () => /"selected":\s*true/.test(herdrL("machine", "list", "--json"));
		assert.equal(remoteSelected(), false, "Local is selected first");
		await pty.click(gammaRow + 1, 6);
		await waitFor(() => Promise.resolve(remoteSelected()), Boolean, "the client switched to the remote machine");
		await waitFor(rows, (r) => tree(r).join("\n") === want.join("\n"), "same order with the remote machine selected", 20_000);
	} finally {
		await pty?.stop();
		spawnSync("herdr", ["server", "stop"], { env: local, stdio: "ignore" });
		spawnSync("herdr", ["--session", remoteSession, "server", "stop"], { env: remote, stdio: "ignore" });
		if (remoteServer?.pid) {
			try {
				process.kill(-remoteServer.pid, "SIGTERM");
			} catch {
				// Already stopped.
			}
		}
		await new Promise((r) => setTimeout(r, 500));
		rmSync(root, { recursive: true, force: true });
	}
});
