/**
 * enable / toggle / disable / refresh / status for the structured Agents sidebar: non-destructive config.toml edits
 * gated by `herdr config check`, live reload of a running server, and the reconciler daemon.
 */
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clearTreeViewAndTokens, herdrRpc, readLiveDaemon, SidebarReconciler, stopDaemon } from "./herdr.mjs";
import {
	applyConfigBlock,
	BLOCK_START,
	MIN_HERDR_VERSION,
	PLUGIN_ID,
	readMode,
	removeConfigBlock,
	resolvePaths,
	touchWakeFile,
	writeAtomic,
	writeMode,
} from "./sidebar.mjs";

export const USAGE = [
	"Usage: herdr-overlook enable     back up config.toml, add the managed [ui.sidebar.agents] block, start the live tree",
	"       herdr-overlook toggle     switch between the structured Space -> Tab tree and Herdr's native Agents panel",
	"       herdr-overlook disable    stop, clear the sidebar, and restore config.toml exactly as it was before enable",
	"       herdr-overlook refresh    reconcile the sidebar now",
	"       herdr-overlook status     show plugin, config block, view mode and daemon state",
	"       herdr-overlook help       print this help",
].join("\n");

function defaultExec(command, args, env) {
	const run = spawnSync(command, args, { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	if (run.error) return { code: 127, stdout: "", stderr: run.error.message };
	return { code: run.status ?? 1, stdout: run.stdout ?? "", stderr: run.stderr ?? "" };
}

function context(deps = {}) {
	const env = deps.env ?? process.env;
	return {
		env,
		paths: resolvePaths(env),
		exec: deps.exec ?? defaultExec,
		log: deps.log ?? (() => {}),
		herdrBin: env.HERDR_BIN_PATH?.trim() || "herdr",
		entryPath: deps.entryPath,
	};
}

function parseVersion(text) {
	const m = /(\d+)\.(\d+)\.(\d+)/.exec(text);
	return m ? m.slice(1, 4).map(Number) : undefined;
}

function ensureHerdrVersion({ exec, env, herdrBin }) {
	const res = exec(herdrBin, ["--version"], env);
	const ver = res.code === 0 ? parseVersion(res.stdout) : undefined;
	if (!ver) throw new Error(`herdr isn't installed or couldn't run (${(res.stderr || res.stdout).trim() || "not found"}).`);
	const min = parseVersion(MIN_HERDR_VERSION);
	const older = ver[0] - min[0] || ver[1] - min[1] || ver[2] - min[2];
	if (older < 0) throw new Error(`herdr ${ver.join(".")} is older than ${MIN_HERDR_VERSION}. Run \`herdr update\` first.`);
}

/**
 * Writes `nextText`, then rolls back unless `herdr config check` accepts it. `config.toml.before-overlook` keeps the
 * file as it was before the first enable; a marker records when enable created the file.
 */
function checkedConfigWrite(ctx, nextText, recordInitialBackup) {
	const { paths, exec, env, herdrBin } = ctx;
	const hadConfig = existsSync(paths.configPath);
	const createdMarker = join(paths.backupsDir, "config.toml.created-by-overlook");
	const initialBackup = join(paths.backupsDir, "config.toml.before-overlook");
	const rollbackBackup = join(paths.backupsDir, "config.toml.bak");
	let savedPath;

	mkdirSync(paths.backupsDir, { recursive: true });
	if (hadConfig) {
		if (recordInitialBackup) {
			copyFileSync(paths.configPath, initialBackup);
			savedPath = initialBackup;
		}
		copyFileSync(paths.configPath, rollbackBackup);
	} else if (recordInitialBackup) {
		writeFileSync(createdMarker, "1\n");
	}

	writeAtomic(paths.configPath, nextText);
	const check = exec(herdrBin, ["config", "check"], { ...env, HERDR_CONFIG_PATH: paths.configPath });
	if (check.code !== 0) {
		if (hadConfig) copyFileSync(rollbackBackup, paths.configPath);
		else rmSync(paths.configPath, { force: true });
		throw new Error(`Refused config.toml update: \`herdr config check\` failed: ${(check.stderr || check.stdout).trim()}`);
	}
	return savedPath;
}

async function serverReachable(socketPath) {
	if (!existsSync(socketPath)) return false;
	try {
		await herdrRpc(socketPath, "ping", {}, 800);
		return true;
	} catch {
		return false;
	}
}

async function reloadIfRunning(socketPath) {
	if (!(await serverReachable(socketPath))) return false;
	await herdrRpc(socketPath, "server.reload_config", {});
	return true;
}

export function spawnDetachedDaemon(entryPath, env) {
	spawn(process.execPath, [entryPath, "daemon"], { detached: true, stdio: "ignore", env }).unref();
}

async function startLive(ctx) {
	const { paths } = ctx;
	if (!(await reloadIfRunning(paths.socketPath))) return false;
	await new SidebarReconciler(paths).reconcileOnce(true);
	if (readLiveDaemon(paths)) {
		touchWakeFile(paths.wakePath);
		return true;
	}
	spawnDetachedDaemon(ctx.entryPath, { ...ctx.env, HERDR_CONFIG_PATH: paths.configPath, HERDR_SOCKET_PATH: paths.socketPath });
	const deadline = Date.now() + 2_000;
	while (Date.now() < deadline && !readLiveDaemon(paths)) await new Promise((r) => setTimeout(r, 25));
	return true;
}

export async function enable(deps) {
	const ctx = context(deps);
	const { paths, log } = ctx;
	ensureHerdrVersion(ctx);
	const existing = existsSync(paths.configPath) ? readFileSync(paths.configPath, "utf8") : "";
	const applied = applyConfigBlock(existing);
	if (applied.changed || !existsSync(paths.configPath)) {
		const backup = checkedConfigWrite(ctx, applied.text, !existing.includes(BLOCK_START));
		if (backup) log(`Backed up ${paths.configPath} -> ${backup}`);
		log(`Added the herdr-overlook [ui.sidebar.agents] block to ${paths.configPath}`);
	} else {
		log(`Kept the current herdr-overlook block in ${paths.configPath}`);
	}
	writeMode(paths, "tree");
	log(
		(await startLive(ctx))
			? "Structured Agents sidebar is live in the running Herdr session."
			: "Structured Agents sidebar enabled; it starts with the next Herdr session.",
	);
}

export async function toggle(deps) {
	const ctx = context(deps);
	const { paths, log } = ctx;
	const mode = readMode(paths);
	if (mode === "off") throw new Error("herdr-overlook isn't enabled yet. Run the enable action first.");
	ensureHerdrVersion(ctx);
	const existing = existsSync(paths.configPath) ? readFileSync(paths.configPath, "utf8") : "";

	if (mode === "tree") {
		writeMode(paths, "native");
		await stopDaemon(paths);
		const removed = removeConfigBlock(existing);
		if (removed.text.length === 0 && existsSync(join(paths.backupsDir, "config.toml.created-by-overlook"))) {
			rmSync(paths.configPath, { force: true });
		} else if (removed.changed) {
			checkedConfigWrite(ctx, removed.text, false);
		}
		if (await reloadIfRunning(paths.socketPath)) await clearTreeViewAndTokens(paths.socketPath);
		log("Switched the Agents sidebar to Herdr's native view.");
		return "native";
	}

	const applied = applyConfigBlock(existing);
	if (applied.changed) checkedConfigWrite(ctx, applied.text, false);
	writeMode(paths, "tree");
	await startLive(ctx);
	log("Switched the Agents sidebar to the structured Space -> Tab tree.");
	return "tree";
}

async function stopAllSessionDaemons(paths) {
	await stopDaemon(paths);
	const sessionsRoot = join(paths.configDir, "sessions");
	let names = [];
	try {
		names = readdirSync(sessionsRoot);
	} catch {
		return;
	}
	for (const name of names) {
		const runtimeDir = join(sessionsRoot, name, "herdr-overlook-runtime");
		await stopDaemon({ daemonPath: join(runtimeDir, "daemon.json"), stopPath: join(runtimeDir, "stop"), wakePath: join(runtimeDir, "wake") });
	}
}

export async function disable(deps) {
	const ctx = context(deps);
	const { paths, log } = ctx;
	rmSync(paths.modePath, { force: true }); // inert first, so no hook restarts a daemon mid-disable
	await stopAllSessionDaemons(paths);
	const running = await serverReachable(paths.socketPath);
	if (running) await clearTreeViewAndTokens(paths.socketPath);

	const createdMarker = join(paths.backupsDir, "config.toml.created-by-overlook");
	if (existsSync(paths.configPath)) {
		const removed = removeConfigBlock(readFileSync(paths.configPath, "utf8"));
		if (removed.changed) {
			if (removed.text.length === 0 && existsSync(createdMarker)) rmSync(paths.configPath, { force: true });
			else checkedConfigWrite(ctx, removed.text, false);
			log(`Restored ${paths.configPath}`);
		}
	}
	rmSync(createdMarker, { force: true });
	rmSync(join(paths.backupsDir, "config.toml.bak"), { force: true });
	if (running) await reloadIfRunning(paths.socketPath);
	rmSync(paths.runtimeDir, { recursive: true, force: true });
	log("Disabled herdr-overlook. Herdr's native Agents sidebar is back.");
}

export async function refresh(deps) {
	const ctx = context(deps);
	if (readMode(ctx.paths) !== "tree") return;
	await new SidebarReconciler(ctx.paths).reconcileOnce(true);
	if (!readLiveDaemon(ctx.paths)) spawnDetachedDaemon(ctx.entryPath, ctx.env);
}

/** Startup/event hook: start the daemon only once `enable` has put the sidebar in tree mode. */
export function ensureDaemon(deps) {
	const ctx = context(deps);
	if (readMode(ctx.paths) !== "tree") return;
	if (readLiveDaemon(ctx.paths)) touchWakeFile(ctx.paths.wakePath);
	else spawnDetachedDaemon(ctx.entryPath, ctx.env);
}

function pluginRegistered(pluginsJsonPath) {
	try {
		const list = JSON.parse(readFileSync(pluginsJsonPath, "utf8"));
		return Array.isArray(list) && list.some((p) => p?.plugin_id === PLUGIN_ID && p?.enabled !== false);
	} catch {
		return false;
	}
}

export function status(deps) {
	const { paths } = context(deps);
	const configText = existsSync(paths.configPath) ? readFileSync(paths.configPath, "utf8") : "";
	const daemon = readLiveDaemon(paths);
	return [
		`plugin (${PLUGIN_ID}): ${pluginRegistered(paths.pluginsJsonPath) ? "installed" : "not installed"}`,
		`config block: ${configText.includes(BLOCK_START) ? "present" : "absent"} (${paths.configPath})`,
		`view mode: ${readMode(paths)}`,
		`reconciler daemon: ${daemon ? `running (pid ${daemon.pid})` : "stopped"}`,
	].join("\n");
}
