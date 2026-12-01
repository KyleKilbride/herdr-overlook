/**
 * Herdr socket RPC, the sidebar reconciler (snapshot -> tokens -> `pane.report_metadata` + `agent.view.set`), and the
 * single-instance reconciler daemon for one Herdr server socket.
 */
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import net from "node:net";
import {
	emptyTokens,
	isForegroundCommandRunning,
	listProcessArgs,
	machineIdentity,
	METADATA_SOURCE,
	processAlive,
	processStartStamp,
	projectSidebarEntries,
	readInstanceId,
	readMode,
	remoteBridgeAttached,
	sessionFromSocketPath,
	siblingTerminalPanesToInspect,
	touchWakeFile,
	writeAtomic,
} from "./sidebar.mjs";
import { BridgedPiTracker } from "./bridged-pi.mjs";
import { collectActiveSubagents, PiHelperTracker } from "./subagents.mjs";

const HEARTBEAT_MS = 750;
const WAKE_POLL_MS = 250;
const VIEW_REASSERT_MS = 10_000;
/** How long a remote-attach check is reused: a `ps` scan per 750 ms heartbeat isn't worth it for a rare change. */
const MACHINE_RECHECK_MS = 5_000;

export function herdrRpc(socketPath, method, params = {}, timeoutMs = 2_000) {
	return new Promise((resolve, reject) => {
		let settled = false;
		let buffer = "";
		const socket = net.createConnection(socketPath);
		const finish = (err, value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			if (err) reject(err);
			else resolve(value);
		};
		const timer = setTimeout(() => finish(new Error(`herdr ${method} timed out after ${timeoutMs}ms`)), timeoutMs);
		timer.unref?.();
		socket.on("error", (err) => finish(err));
		socket.on("connect", () => {
			const id = `herdr-overlook:${method}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
			socket.write(`${JSON.stringify({ id, method, params })}\n`);
		});
		socket.on("data", (chunk) => {
			buffer += chunk.toString("utf8");
			const nl = buffer.indexOf("\n");
			if (nl < 0) return;
			try {
				const parsed = JSON.parse(buffer.slice(0, nl));
				if (parsed.error) finish(new Error(`herdr ${method}: ${parsed.error.message || parsed.error.code || "unknown error"}`));
				else finish(undefined, parsed.result);
			} catch (err) {
				finish(err);
			}
		});
		socket.on("end", () => finish(new Error(`herdr ${method}: socket closed before reply`)));
	});
}

async function readSnapshot(socketPath) {
	const res = await herdrRpc(socketPath, "session.snapshot", {});
	return res.snapshot ?? res;
}

async function readProcessInfo(socketPath, paneId) {
	const res = await herdrRpc(socketPath, "pane.process_info", { pane_id: paneId });
	return res.process_info ?? res;
}

async function readPaneScreen(socketPath, paneId) {
	const res = await herdrRpc(socketPath, "pane.read", { pane_id: paneId, source: "detection", lines: 60 });
	return res.read?.text ?? "";
}

/** Sorting on `$overlook_rank` (never rendered) keeps Herdr's order identical to the projection across moves. */
async function applyTreeView(socketPath) {
	await herdrRpc(socketPath, "agent.view.set", {
		source: METADATA_SOURCE,
		label: "spaces",
		sort: [{ field: { token: "overlook_rank" }, order: "asc" }],
	});
}

export async function clearTreeViewAndTokens(socketPath) {
	try {
		await herdrRpc(socketPath, "agent.view.clear", { source: METADATA_SOURCE });
	} catch {
		// Server offline or view already cleared.
	}
	try {
		const snap = await readSnapshot(socketPath);
		const tokens = emptyTokens();
		await Promise.allSettled(
			(snap.panes ?? []).map((p) => herdrRpc(socketPath, "pane.report_metadata", { pane_id: p.pane_id, source: METADATA_SOURCE, tokens })),
		);
	} catch {
		// Server offline.
	}
}

function tokensEqual(a, b) {
	if (!a) return false;
	const keys = Object.keys(b);
	return Object.keys(a).length === keys.length && keys.every((k) => a[k] === b[k]);
}

export class SidebarReconciler {
	constructor(paths, deps = {}) {
		this.paths = paths;
		this.published = new Map();
		this.piTracker = new PiHelperTracker(deps);
		this.bridgedPi = new BridgedPiTracker(deps);
		this.lastViewAppliedAt = 0;
		this.now = deps.now ?? Date.now;
		this.machineDeps = {
			host: deps.host,
			instanceId: deps.instanceId,
			listProcessArgs: deps.listProcessArgs ?? listProcessArgs,
			uid: deps.uid ?? process.getuid?.(),
		};
		this.machine = undefined;
		this.machineCheckedAt = 0;
	}

	/** Local vs SSH-attached identity of this server, rechecked every `MACHINE_RECHECK_MS`. */
	machineAt(nowMs) {
		if (!this.machine || nowMs - this.machineCheckedAt >= MACHINE_RECHECK_MS) {
			const { host, uid } = this.machineDeps;
			this.machineDeps.instanceId ??= readInstanceId(this.paths);
			const session = sessionFromSocketPath(this.paths.socketPath);
			const remote = uid !== undefined && remoteBridgeAttached(this.machineDeps.listProcessArgs(), uid, session);
			this.machine = machineIdentity({ host, instanceId: this.machineDeps.instanceId, session, remote });
			this.machineCheckedAt = nowMs;
		}
		return this.machine;
	}

	resetCache() {
		this.published.clear();
		this.lastViewAppliedAt = 0;
	}

	stoodDown() {
		return existsSync(this.paths.stopPath) || readMode(this.paths) !== "tree";
	}

	/** One reconcile pass; returns the agent pane ids it published for. */
	async reconcileOnce(forceView = false) {
		if (existsSync(this.paths.stopPath)) return [];
		if (readMode(this.paths) !== "tree") {
			if (this.published.size > 0) {
				this.published.clear();
				await clearTreeViewAndTokens(this.paths.socketPath);
			}
			return [];
		}
		const socketPath = this.paths.socketPath;
		const processInfo = (paneId) => readProcessInfo(socketPath, paneId);
		const snapshot = await this.bridgedPi.normalize(await readSnapshot(socketPath), {
			processInfo,
			readPane: (paneId) => readPaneScreen(socketPath, paneId),
		});
		if (this.stoodDown()) return [];

		// pane.process_info only for non-agent sibling panes of idle agents.
		const siblingRunningTabs = new Set();
		await Promise.all(
			[...siblingTerminalPanesToInspect(snapshot)].map(async ([tabId, paneIds]) => {
				for (const paneId of paneIds) {
					try {
						if (isForegroundCommandRunning(await processInfo(paneId))) {
							siblingRunningTabs.add(tabId);
							return;
						}
					} catch {
						// Pane closed mid-snapshot.
					}
				}
			}),
		);
		if (this.stoodDown()) return [];

		const nowMs = this.now();
		const subagentsByPane = await collectActiveSubagents(snapshot, {
			claudeDir: this.paths.claudeDir,
			piTracker: this.piTracker,
			processInfo,
			nowMs,
		});
		const projected = projectSidebarEntries(snapshot, { siblingRunningTabs, subagentsByPane, machine: this.machineAt(nowMs) });

		const currentAgentPanes = new Set();
		const allPanes = new Set(snapshot.panes.map((p) => p.pane_id));
		const writes = [];
		const report = (paneId, tokens) => herdrRpc(socketPath, "pane.report_metadata", { pane_id: paneId, source: METADATA_SOURCE, tokens });

		for (const entry of projected) {
			currentAgentPanes.add(entry.paneId);
			if (tokensEqual(this.published.get(entry.paneId), entry.tokens)) continue;
			this.published.set(entry.paneId, { ...entry.tokens });
			writes.push(report(entry.paneId, entry.tokens).catch(() => this.published.delete(entry.paneId)));
		}
		// Clear tokens on panes whose agent exited while the pane stayed open.
		for (const paneId of [...this.published.keys()]) {
			if (currentAgentPanes.has(paneId)) continue;
			this.published.delete(paneId);
			if (allPanes.has(paneId)) writes.push(report(paneId, emptyTokens()).catch(() => {}));
		}
		await Promise.all(writes);
		if (this.stoodDown()) return [];

		if (forceView || nowMs - this.lastViewAppliedAt >= VIEW_REASSERT_MS) {
			await applyTreeView(socketPath);
			this.lastViewAppliedAt = nowMs;
		}
		return [...currentAgentPanes].sort();
	}
}

// ---------------------------------------------------------------------------
// Single-instance daemon
// ---------------------------------------------------------------------------

export function readLiveDaemon(paths) {
	try {
		const rec = JSON.parse(readFileSync(paths.daemonPath, "utf8"));
		if (typeof rec.pid === "number" && processAlive(rec.pid, rec.start)) return rec;
		rmSync(paths.daemonPath, { force: true });
	} catch {
		// No daemon record.
	}
	return undefined;
}

export async function stopDaemon(paths) {
	const live = readLiveDaemon(paths);
	if (!live) {
		rmSync(paths.stopPath, { force: true });
		return false;
	}
	try {
		writeAtomic(paths.stopPath, `${Date.now()}\n`);
		touchWakeFile(paths.wakePath);
		process.kill(live.pid, "SIGTERM");
	} catch {
		// Already exited.
	}
	const deadline = Date.now() + 1_000;
	while (Date.now() < deadline && processAlive(live.pid)) await new Promise((r) => setTimeout(r, 25));
	if (processAlive(live.pid, live.start)) {
		try {
			process.kill(live.pid, "SIGKILL");
		} catch {
			// Already exited.
		}
	}
	rmSync(paths.daemonPath, { force: true });
	rmSync(paths.stopPath, { force: true });
	return true;
}

const BROADCAST_EVENTS = [
	"workspace.created",
	"workspace.closed",
	"workspace.renamed",
	"workspace.moved",
	"workspace.reordered",
	"workspace.focused",
	"worktree.created",
	"worktree.opened",
	"worktree.removed",
	"tab.created",
	"tab.closed",
	"tab.renamed",
	"tab.moved",
	"tab.focused",
	"pane.created",
	"pane.closed",
	"pane.exited",
	"pane.focused",
	"pane.moved",
	"pane.agent_detected",
	"layout.updated",
];

/** Opens an `events.subscribe` stream; `onEvent(isAck, line)` per line, `onClose` once. */
function subscribe(socketPath, id, subscriptions, onEvent, onClose) {
	const stream = net.createConnection(socketPath);
	let buf = "";
	let acked = false;
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		stream.destroy();
		onClose();
	};
	stream.on("connect", () => stream.write(`${JSON.stringify({ id, method: "events.subscribe", params: { subscriptions } })}\n`));
	stream.on("data", (chunk) => {
		buf += chunk.toString("utf8");
		let nl = buf.indexOf("\n");
		while (nl >= 0) {
			const line = buf.slice(0, nl);
			buf = buf.slice(nl + 1);
			nl = buf.indexOf("\n");
			onEvent(!acked, line);
			acked = true;
		}
	});
	stream.on("error", close);
	stream.on("close", close);
	return stream;
}

/**
 * Runs the reconciler for `paths.socketPath` until `stop` is requested, the mode leaves `tree`, or the socket goes
 * away. Wakes on Herdr events, the wake file, and a heartbeat (sibling foreground commands emit no events).
 */
export async function runDaemon(paths) {
	const existing = readLiveDaemon(paths);
	if (existing && existing.pid !== process.pid) {
		touchWakeFile(paths.wakePath);
		return;
	}
	rmSync(paths.stopPath, { force: true });
	writeAtomic(paths.daemonPath, `${JSON.stringify({ pid: process.pid, start: processStartStamp(process.pid), startedAt: Date.now() })}\n`);

	const reconciler = new SidebarReconciler(paths);
	let stopped = false;
	let inFlight = false;
	let rerun = false;
	let forceNextView = true;
	let mainSub;
	let statusSub;
	let statusKey = "";
	let retryTimer;
	let backoff = 0;
	let lastWakeMtime = statSync(paths.wakePath, { throwIfNoEntry: false })?.mtimeMs ?? 0;
	let resolveDone;
	const done = new Promise((r) => {
		resolveDone = r;
	});

	const shouldExit = () => existsSync(paths.stopPath) || !existsSync(paths.socketPath) || readMode(paths) !== "tree";

	const cleanup = () => {
		if (stopped) return;
		stopped = true;
		clearInterval(heartbeat);
		clearInterval(wakeTimer);
		clearTimeout(retryTimer);
		mainSub?.destroy();
		statusSub?.destroy();
		try {
			if (JSON.parse(readFileSync(paths.daemonPath, "utf8")).pid === process.pid) rmSync(paths.daemonPath, { force: true });
		} catch {
			// Already gone.
		}
		rmSync(paths.stopPath, { force: true });
		resolveDone();
	};

	// Herdr 0.9.5 requires `pane_id` on each `pane.agent_status_changed` subscription, so keep a second stream aligned
	// with the current agent panes.
	const syncStatusSubscription = (agentPaneIds) => {
		const key = agentPaneIds.join(",");
		if (stopped || key === statusKey) return;
		statusKey = key;
		statusSub?.destroy();
		statusSub = undefined;
		if (agentPaneIds.length === 0) return;
		const stream = subscribe(
			paths.socketPath,
			"herdr-overlook-status-sub",
			agentPaneIds.map((pane_id) => ({ type: "pane.agent_status_changed", pane_id })),
			(isAck) => {
				if (!isAck) schedule(false);
			},
			() => {
				if (statusSub === stream) statusKey = "";
			},
		);
		statusSub = stream;
	};

	const schedule = (forceView) => {
		if (stopped) return;
		if (shouldExit()) {
			cleanup();
			return;
		}
		if (forceView) forceNextView = true;
		if (inFlight) {
			rerun = true;
			return;
		}
		inFlight = true;
		const applyView = forceNextView;
		forceNextView = false;
		reconciler
			.reconcileOnce(applyView)
			.then(syncStatusSubscription)
			.catch(() => {
				if (!existsSync(paths.socketPath)) cleanup();
			})
			.finally(() => {
				inFlight = false;
				if (rerun && !stopped) {
					rerun = false;
					schedule(false);
				}
			});
	};

	const connectMain = () => {
		if (stopped) return;
		if (shouldExit()) {
			cleanup();
			return;
		}
		mainSub = subscribe(
			paths.socketPath,
			"herdr-overlook-sub",
			BROADCAST_EVENTS.map((type) => ({ type })),
			(isAck, line) => {
				if (isAck) {
					try {
						if (JSON.parse(line).error) return;
					} catch {
						return;
					}
					backoff = 0;
					reconciler.resetCache();
					statusKey = "";
					schedule(true);
					return;
				}
				schedule(false);
			},
			() => {
				if (stopped) return;
				if (shouldExit()) {
					cleanup();
					return;
				}
				backoff++;
				retryTimer = setTimeout(connectMain, Math.min(15_000, 400 * 2 ** Math.min(backoff, 5)));
			},
		);
	};

	const wakeTimer = setInterval(() => {
		const mtime = statSync(paths.wakePath, { throwIfNoEntry: false })?.mtimeMs ?? 0;
		if (mtime !== lastWakeMtime) {
			lastWakeMtime = mtime;
			schedule(false);
		}
	}, WAKE_POLL_MS);
	const heartbeat = setInterval(() => schedule(false), HEARTBEAT_MS);

	process.once("SIGTERM", cleanup);
	process.once("SIGINT", cleanup);
	process.once("SIGHUP", cleanup);

	connectMain();
	schedule(true);
	await done;
}
