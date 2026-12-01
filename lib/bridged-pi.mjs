/**
 * Bridged Pi panes. Provider extensions such as `pi-claude-bridge` and `pi-antigravity-acp-provider` run a `claude` /
 * ACP child inside Pi's pane with Herdr's pane env inherited. Its agent hooks take over Herdr's detection: the pane
 * reads as `claude` with the bridge's session, and Herdr's status no longer follows Pi. This module recognises those
 * panes and restores what the sidebar needs: the `pi` identity, Pi's working / done / idle state from its own screen,
 * and Pi's session file so background helper rows still resolve.
 */
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { piPidFromProcessInfo } from "./subagents.mjs";

const SPINNER = "[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]";
// Herdr's own Pi screen rules (agent-detection `pi.toml`: `working_literal`, `working_border`). Pi has no blocked rule.
const WORKING_LINE = new RegExp(`^(?:── )?${SPINNER} Working(?: ─+)?$`);
const WORK_TOKEN = "pi_subagents_work_v1";

/** Whether Pi's recent screen shows it working, by Herdr's Pi detection rules. */
export function piScreenWorking(text) {
	if (!text) return false;
	if (text.includes("Working...")) return true;
	return text.split("\n").some((line) => WORKING_LINE.test(line.trim()));
}

/**
 * A pane under Pi's own terminal title (`π - …`) that Herdr reports as another agent, or as `pi` but with another
 * agent's session (the bridge's `herdr:claude` session id replaced Pi's session file).
 */
export function isBridgedPiCandidate(agent) {
	if (!/^π(\s|$)/.test(agent.terminal_title ?? "")) return false;
	return agent.agent !== "pi" || agent.agent_session?.kind !== "path";
}

/** pi-subagents' session ownership hash (`sha256(sessionFile)`, base64url) from its work token on the pane. */
export function workTokenHash(agent) {
	const value = agent.tokens?.[WORK_TOKEN];
	const hash = typeof value === "string" ? value.split(":")[0] : "";
	return hash || undefined;
}

export const sessionHash = (path) => createHash("sha256").update(path, "utf8").digest("base64url");

/** Pi's session dir name for a cwd (pi-subagents `getDefaultSessionDirFor`). */
export const sessionDirName = (cwd) => `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;

function listDir(dir) {
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
}

/** The `.jsonl` under `roots` whose path hashes to `hash`, trying the cwd's own session dir first. */
export function resolveSessionByHash(hash, roots, cwd) {
	const match = (dir) => listDir(dir).find((f) => f.endsWith(".jsonl") && sessionHash(join(dir, f)) === hash);
	for (const root of roots) {
		if (!cwd) break;
		const dir = join(root, sessionDirName(cwd));
		const file = match(dir);
		if (file) return join(dir, file);
	}
	for (const root of roots) {
		for (const sub of listDir(root)) {
			const file = match(join(root, sub));
			if (file) return join(root, sub, file);
		}
	}
	return undefined;
}

export class BridgedPiTracker {
	constructor({ env = process.env } = {}) {
		const home = env.HOME?.trim() || homedir();
		this.defaultRoots = [env.PI_CODING_AGENT_DIR?.trim() && join(env.PI_CODING_AGENT_DIR.trim(), "sessions"), join(home, ".pi", "agent", "sessions")].filter(Boolean);
		this.learnedRoots = new Set();
		this.panes = new Map(); // pane id -> { pid, cwd, hash, sessionFile, working, unread }
	}

	roots() {
		return [...new Set([...this.learnedRoots, ...this.defaultRoots])];
	}

	async piProcess(agent, processInfo) {
		const cached = this.panes.get(agent.pane_id);
		if (cached) {
			try {
				process.kill(cached.pid, 0);
				return cached;
			} catch (error) {
				if (error?.code === "EPERM") return cached;
			}
		}
		const info = await processInfo(agent.pane_id).catch(() => undefined);
		const pid = piPidFromProcessInfo(info);
		if (!pid) return undefined;
		const cwd = info.foreground_processes.find((p) => p.pid === pid)?.cwd || agent.foreground_cwd || agent.cwd;
		const entry = { pid, cwd, hash: undefined, sessionFile: undefined, working: false, unread: false };
		this.panes.set(agent.pane_id, entry);
		return entry;
	}

	/**
	 * Returns a snapshot whose bridged Pi agents read as `pi`, with Pi's own working / done / idle state and its session
	 * file (when pi-subagents' work token names it), so projection and helper discovery treat them like any Pi pane.
	 */
	async normalize(snapshot, { processInfo, readPane }) {
		for (const agent of snapshot.agents) {
			if (agent.agent === "pi" && agent.agent_session?.kind === "path" && agent.agent_session.value) {
				this.learnedRoots.add(dirname(dirname(agent.agent_session.value)));
			}
		}
		const seen = new Set();
		const agents = [];
		for (const agent of snapshot.agents) {
			if (!isBridgedPiCandidate(agent)) {
				agents.push(agent);
				continue;
			}
			const entry = await this.piProcess(agent, processInfo);
			if (!entry) {
				this.panes.delete(agent.pane_id);
				agents.push(agent);
				continue;
			}
			seen.add(agent.pane_id);

			// Herdr still tracks Pi's state when it still names the agent `pi`; only the session needs restoring then.
			let status = agent.agent_status;
			if (agent.agent !== "pi") {
				const working = piScreenWorking(await readPane(agent.pane_id).catch(() => ""));
				// Done (unread) the way Herdr means it: work finished while nobody was looking, until the pane is focused.
				// `agent.focused` is focus within its tab; Herdr's global focus is the snapshot's `focused_pane_id`.
				if (working || snapshot.focused_pane_id === agent.pane_id) entry.unread = false;
				else if (entry.working) entry.unread = true;
				entry.working = working;
				status = working ? "working" : entry.unread ? "done" : "idle";
			}

			const hash = workTokenHash(agent);
			if (hash && hash !== entry.hash) {
				const file = resolveSessionByHash(hash, this.roots(), entry.cwd);
				if (file) {
					entry.hash = hash;
					entry.sessionFile = file;
				}
			}

			agents.push({
				...agent,
				agent: "pi",
				display_agent: "pi",
				agent_status: status,
				agent_session: entry.sessionFile ? { source: "herdr-overlook", agent: "pi", kind: "path", value: entry.sessionFile } : null,
			});
		}
		for (const paneId of [...this.panes.keys()]) if (!seen.has(paneId)) this.panes.delete(paneId);
		return { ...snapshot, agents };
	}
}
