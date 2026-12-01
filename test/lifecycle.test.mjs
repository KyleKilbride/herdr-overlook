import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { disable, enable, ensureDaemon, toggle } from "../lib/lifecycle.mjs";
import { BLOCK_START, readMode, resolvePaths, writeAtomic } from "../lib/sidebar.mjs";
import { fakeHerdrExec, startFakeHerdr } from "./fake-herdr.mjs";

const root = mkdtempSync("/tmp/ovl-");
after(() => rmSync(root, { recursive: true, force: true }));

const snapshot = {
	workspaces: [{ workspace_id: "w1", label: "alpha" }],
	tabs: [{ tab_id: "w1:t1", workspace_id: "w1", label: "api" }],
	panes: [{ pane_id: "w1:p1", tab_id: "w1:t1" }],
	agents: [{ pane_id: "w1:p1", workspace_id: "w1", tab_id: "w1:t1", agent: "claude", agent_status: "idle" }],
};

let n = 0;
function setup(original) {
	const dir = join(root, String(++n));
	const env = { HOME: join(dir, "home"), HERDR_CONFIG_PATH: join(dir, "herdr", "config.toml"), HERDR_SOCKET_PATH: join(dir, "h.sock") };
	mkdirSync(dirname(env.HERDR_CONFIG_PATH), { recursive: true });
	if (original !== undefined) writeFileSync(env.HERDR_CONFIG_PATH, original);
	const spawned = [];
	const deps = {
		env,
		exec: fakeHerdrExec,
		entryPath: "unused",
		// A stand-in daemon process the lifecycle can find, wake and stop like the real one.
		spawnDaemon: () => {
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
			child.unref();
			spawned.push(child.pid);
			writeAtomic(resolvePaths(env).daemonPath, `${JSON.stringify({ pid: child.pid })}\n`);
		},
	};
	const config = () => (existsSync(env.HERDR_CONFIG_PATH) ? readFileSync(env.HERDR_CONFIG_PATH, "utf8") : undefined);
	const alive = (pid) => {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	};
	after(() => spawned.forEach((pid) => alive(pid) && process.kill(pid, "SIGKILL")));
	return { env, deps, paths: resolvePaths(env), config, spawned, alive };
}

test("enable and disable round-trip a config that already has a warning Herdr reports (unknown key)", async () => {
	const original = "onboarding = false\r\nbogus_key = 1\r\n\r\n";
	const t = setup(original);
	assert.equal(fakeHerdrExec("herdr", ["config", "check"], t.env).code, 1, "the user's config already fails the check");

	await enable(t.deps);
	assert.ok(t.config().includes(BLOCK_START));
	assert.equal(readFileSync(join(t.paths.backupsDir, "config.toml.before-overlook"), "utf8"), original);
	assert.equal(readMode(t.paths), "tree");

	await disable(t.deps);
	assert.equal(t.config(), original);
	assert.equal(readMode(t.paths), "off");
});

test("disable after the user adds a warning outside the block restores their edit, stops the daemon and clears the sidebar", async () => {
	const t = setup("onboarding = false\n");
	const herdr = await startFakeHerdr(t.paths.socketPath, { snapshot });
	try {
		await enable(t.deps);
		assert.equal(t.spawned.length, 1, "enable started the daemon live");
		assert.ok(t.alive(t.spawned[0]));
		assert.ok(herdr.methods().includes("server.reload_config"));

		writeFileSync(t.env.HERDR_CONFIG_PATH, `# mine\nlater_key = 2\n${t.config()}`);
		herdr.reset();
		await disable(t.deps);
		assert.equal(t.config(), "# mine\nlater_key = 2\nonboarding = false\n");
		assert.equal(readMode(t.paths), "off");
		await new Promise((r) => setTimeout(r, 100));
		assert.equal(t.alive(t.spawned[0]), false, "daemon stopped");
		assert.deepEqual(herdr.callsOf("agent.view.clear"), [{ source: "herdr-overlook" }]);
		assert.ok(herdr.callsOf("pane.report_metadata").every((p) => Object.values(p.tokens).every((v) => v === null)));
		assert.ok(herdr.methods().includes("server.reload_config"));
	} finally {
		await herdr.close();
	}
});

test("enable refuses and rolls back only when our block adds a new problem", async () => {
	const original = "onboarding = false\nbogus_key = 1\n";
	const t = setup(original);
	// A Herdr that doesn't know [ui.sidebar.agents] yet.
	const olderHerdr = (command, args, env) => {
		const res = fakeHerdrExec(command, args, env);
		if (args[1] !== "check" || !readFileSync(env.HERDR_CONFIG_PATH, "utf8").includes("[ui.sidebar.agents]")) return res;
		return { code: 1, stdout: `${res.stdout.replace("config: ok\n", "config: issues found\n")}unknown config key ui.sidebar.agents; ignoring key\n`, stderr: "" };
	};
	await assert.rejects(enable({ ...t.deps, exec: olderHerdr }), /reported: unknown config key ui\.sidebar\.agents/);
	assert.equal(t.config(), original);
	assert.equal(readMode(t.paths), "off");
});

test("toggle drops the block and stops the daemon, then brings both back, with a warning in the config throughout", async () => {
	const original = "bogus_key = 1\n";
	const t = setup(original);
	const herdr = await startFakeHerdr(t.paths.socketPath, { snapshot });
	try {
		await enable(t.deps);
		herdr.reset();
		assert.equal(await toggle(t.deps), "native");
		assert.equal(t.config(), original);
		assert.equal(readMode(t.paths), "native");
		assert.deepEqual(herdr.callsOf("agent.view.clear"), [{ source: "herdr-overlook" }]);
		await new Promise((r) => setTimeout(r, 100));
		assert.equal(t.alive(t.spawned[0]), false);

		ensureDaemon(t.deps);
		assert.equal(t.spawned.length, 1, "hooks stay inert in native mode");

		assert.equal(await toggle(t.deps), "tree");
		assert.ok(t.config().includes(BLOCK_START));
		assert.equal(t.spawned.length, 2);
		assert.ok(herdr.callsOf("agent.view.set").length > 0);

		await disable(t.deps);
		assert.equal(t.config(), original);
	} finally {
		await herdr.close();
	}
});

test("no config.toml: enable creates one and disable removes it; damaged markers stop disable before it changes anything", async () => {
	const t = setup(undefined);
	await enable(t.deps);
	assert.ok(t.config().includes(BLOCK_START));
	await disable(t.deps);
	assert.equal(t.config(), undefined);

	const u = setup("a = 1\n");
	await enable(u.deps);
	const damaged = u.config().replace("# <<< herdr-overlook <<<", "");
	writeFileSync(u.env.HERDR_CONFIG_PATH, damaged);
	await assert.rejects(disable(u.deps), /damaged/);
	assert.equal(u.config(), damaged);
	assert.equal(readMode(u.paths), "tree", "still enabled: nothing was half-undone");
});

test("toggle before enable refuses", async () => {
	const t = setup("a = 1\n");
	await assert.rejects(toggle(t.deps), /isn't enabled yet/);
	assert.equal(t.config(), "a = 1\n");
});
