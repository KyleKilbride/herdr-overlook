/**
 * Pure owners of the structured Agents sidebar: Herdr paths and view mode, sibling-terminal foreground
 * classification, the Space -> Tab -> subagent projection into `$overlook_*` tokens, and the byte-reversible fenced
 * `[ui.sidebar.agents]` block in Herdr's config.toml.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";

export const PLUGIN_ID = "herdr-overlook";
export const METADATA_SOURCE = "herdr-overlook";
export const MIN_HERDR_VERSION = "0.9.5";
export const BLOCK_START = "# >>> herdr-overlook >>>";
export const BLOCK_END = "# <<< herdr-overlook <<<";
export const SUBAGENT_SLOT_COUNT = 8;

const PRE_FENCE_TAIL_PREFIX = "# pre-fence-tail: ";
const MAX_TOKEN_CHARS = 76;

/**
 * Herdr trims leading ASCII whitespace on token values and applies a 2-column hanging indent only on rendered rows
 * after the first rendered row of an entry. Prefixing a zero-width space keeps intentional indentation intact.
 */
const ZWSP = "\u200b";

/** `"○"` (Herdr's own idle mark) avoids a double-middot `"· · "` when Herdr joins state and row with `" · "`. */
const STATE_GLYPHS = {
	blocked: "!",
	done: "✓",
	working: "●",
	idle_terminal_running: "▸",
	idle: "○",
};

// ---------------------------------------------------------------------------
// Paths, view mode, small fs/process helpers
// ---------------------------------------------------------------------------

export function resolvePaths(env = process.env) {
	const home = env.HOME?.trim() || homedir();
	const xdg = env.XDG_CONFIG_HOME?.trim();
	const xdgConfig = xdg && isAbsolute(xdg) ? xdg : join(home, ".config");
	const configPath = env.HERDR_CONFIG_PATH?.trim() || join(xdgConfig, "herdr", "config.toml");
	const configDir = dirname(configPath);
	const session = env.HERDR_SESSION?.trim() || undefined;
	const socketPath =
		env.HERDR_SOCKET_PATH?.trim() ||
		(session ? join(configDir, "sessions", session, "herdr.sock") : join(configDir, "herdr.sock"));
	// runtimeDir is per server socket and disjoint from stateDir, so clearing daemon files never deletes backups.
	const runtimeDir = join(dirname(socketPath), "herdr-overlook-runtime");
	const stateDir = join(configDir, "herdr-overlook");
	return {
		configPath,
		configDir,
		pluginsJsonPath: join(configDir, "plugins.json"),
		socketPath,
		runtimeDir,
		wakePath: join(runtimeDir, "wake"),
		daemonPath: join(runtimeDir, "daemon.json"),
		stopPath: join(runtimeDir, "stop"),
		stateDir,
		modePath: join(stateDir, "mode.txt"),
		instanceIdPath: join(stateDir, "instance-id"),
		backupsDir: join(stateDir, "backups"),
		claudeDir: env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude"),
	};
}

export function writeAtomic(filePath, content) {
	mkdirSync(dirname(filePath), { recursive: true });
	const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	writeFileSync(tmp, content);
	renameSync(tmp, filePath);
}

export function touchWakeFile(wakePath) {
	try {
		mkdirSync(dirname(wakePath), { recursive: true });
		const now = new Date();
		if (existsSync(wakePath)) utimesSync(wakePath, now, now);
		else closeSync(openSync(wakePath, "a"));
	} catch {
		// Wake hints are best-effort; the reconciler's heartbeat still catches up.
	}
}

/** `"tree"` or `"native"` once `enable` has run; `"off"` before that (the plugin stays inert). */
export function readMode(paths) {
	try {
		const raw = readFileSync(paths.modePath, "utf8").trim();
		return raw === "native" || raw === "tree" ? raw : "off";
	} catch {
		return "off";
	}
}

export function writeMode(paths, mode) {
	writeAtomic(paths.modePath, `${mode}\n`);
}

/** Process start stamp in the C locale and UTC, so a reused pid never passes for the original process. */
export function processStartStamp(pid) {
	const run = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
		encoding: "utf8",
		env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
	});
	return run.status === 0 ? run.stdout.trim() || undefined : undefined;
}

export function processAlive(pid, startStamp) {
	try {
		process.kill(pid, 0);
	} catch (error) {
		if (error?.code !== "EPERM") return false;
	}
	if (!startStamp) return true;
	const now = processStartStamp(pid);
	return now === undefined || now === startStamp;
}

// ---------------------------------------------------------------------------
// Foreground process classification (sibling terminal panes)
// ---------------------------------------------------------------------------

const KNOWN_SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "tcsh", "csh", "nu", "pwsh", "xonsh", "elvish"]);
const SHELL_OPTIONS_WITH_ARG = new Set(["-o", "+o", "--rcfile", "--init-file"]);

function shellExecutableName(raw) {
	return basename(raw.trim()).replace(/^-+/, "").toLowerCase();
}

/** Whether a shell's argv is an interactive prompt rather than a script, stdin (`-s`) or `-c` run. */
function isInteractiveShellInvocation(argv) {
	if (!argv || argv.length <= 1) return true;
	for (let i = 1; i < argv.length; i++) {
		const arg = argv[i] ?? "";
		if (!arg) continue;
		if (arg === "-c" || arg === "-s" || arg === "--command" || arg === "--stdin" || /^-[a-zA-Z]*[cs]/.test(arg)) {
			return false;
		}
		if (arg === "--") return i + 1 >= argv.length;
		if (SHELL_OPTIONS_WITH_ARG.has(arg)) {
			i++;
			continue;
		}
		if (arg.startsWith("-") || arg.startsWith("+")) continue;
		return false; // positional argument: a script file (`bash ./run.sh`)
	}
	return true;
}

/**
 * True when a terminal pane (Herdr `pane.process_info`) has a non-shell foreground process running, including
 * `exec <cmd>` replacing the shell and non-interactive shell script / `-s` / `-c` runs; false at an idle prompt.
 */
export function isForegroundCommandRunning(info) {
	const procs = info?.foreground_processes;
	if (!procs || procs.length === 0) return false;
	for (const proc of procs) {
		const exe = shellExecutableName(proc.name || proc.argv0 || proc.argv?.[0] || "");
		if (!exe) continue;
		if (!KNOWN_SHELLS.has(exe)) return true;
		if (info?.shell_pid != null && proc.pid === info.shell_pid) continue;
		if (!isInteractiveShellInvocation(proc.argv)) return true;
	}
	return false;
}

// ---------------------------------------------------------------------------
// Sidebar projection & tokens
// ---------------------------------------------------------------------------

function clipToken(text, maxChars = MAX_TOKEN_CHARS) {
	const clean = text.replace(/[\r\n\t]+/g, " ").trim();
	const chars = Array.from(clean);
	if (chars.length <= maxChars) return clean;
	return `${chars.slice(0, maxChars - 1).join("")}…`;
}

function resolveAgentState(agentStatus, siblingTerminalRunning) {
	if (agentStatus === "blocked" || agentStatus === "done" || agentStatus === "working") return agentStatus;
	return siblingTerminalRunning ? "idle_terminal_running" : "idle";
}

/**
 * `<tabLabel> · <agentKind>`, minus the suffix when the tab label already names the agent as a standalone segment
 * (e.g. `herdr-automatic-rename`'s `"[1] pi"` or `"[1] repo › pi"`), but kept for hyphenated names like `"pi-work"`.
 */
export function formatAgentRowLabel(tabLabel, agentKind) {
	const cleanTab = tabLabel.trim();
	const cleanKind = agentKind.trim();
	if (!cleanKind) return cleanTab;
	const target = cleanKind.toLowerCase();
	const segments = cleanTab.split(/[\s›·/:|()[\]]+/).filter(Boolean);
	if (segments.some((seg) => seg.toLowerCase() === target)) return cleanTab;
	return `${cleanTab} · ${cleanKind}`;
}

// ---------------------------------------------------------------------------
// Machine identity (multi-machine Herdr windows)
// ---------------------------------------------------------------------------

/** Herdr's session name for a server API socket: `<config>/sessions/<name>/herdr.sock`, otherwise `default`. */
export function sessionFromSocketPath(socketPath) {
	const dir = dirname(socketPath);
	return basename(dirname(dir)) === "sessions" ? basename(dir) : "default";
}

/**
 * Whether a saved-machine client is attached to `session` over SSH. Herdr attaches it by running
 * `herdr [--session <name>] remote-client-bridge` on this host (no `--session` means `default`). `psLines` are
 * `<uid> <args>` lines from `ps -A -o uid=,args=`; only `uid`'s processes count, so another user's Herdr never matches.
 * Only that exact argv shape counts: the client machine's own `ssh … exec herdr remote-client-bridge` must not.
 * shortcut: matches the session name, not the config dir, so a bridge to a same-named session under another
 * HOME/XDG_CONFIG_HOME of the same user also matches; upgrade if that ever needs telling apart.
 */
export function remoteBridgeAttached(psLines, uid, session) {
	for (const line of psLines) {
		const [owner, ...argv] = line.trim().split(/\s+/);
		if (Number(owner) !== uid) continue;
		if (basename(argv[0] ?? "") !== "herdr") continue;
		const bridgeSession =
			argv[1] === "remote-client-bridge" ? "default" : argv[1] === "--session" && argv[3] === "remote-client-bridge" ? argv[2] : undefined;
		if (bridgeSession === session) return true;
	}
	return false;
}

export function listProcessArgs() {
	const run = spawnSync("ps", ["-A", "-o", "uid=,args="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
	return run.status === 0 ? run.stdout.split("\n") : [];
}

/**
 * A random id written once per Herdr config dir, so two servers with the same hostname (`ubuntu`, `raspberrypi`)
 * still get distinct rank namespaces. An unreadable or invalid file is replaced.
 */
export function readInstanceId(paths) {
	try {
		const id = readFileSync(paths.instanceIdPath, "utf8").trim();
		if (/^[0-9a-f]{8}$/.test(id)) return id;
	} catch {
		// Not written yet.
	}
	const id = randomBytes(4).toString("hex");
	try {
		writeAtomic(paths.instanceIdPath, `${id}\n`);
	} catch {
		// Read-only state dir: still unique for this daemon's lifetime.
	}
	return id;
}

/**
 * This server's place in a multi-machine Herdr window, which sorts every machine's rows together on one
 * `overlook_rank` string: `remote` puts it below Local, `hostKey` (hostname, instance id, session) keeps its rows
 * contiguous, `shortHost` labels them.
 */
export function machineIdentity({ host = hostname(), instanceId = "", session = "default", remote = false } = {}) {
	const cleanHost = host.trim() || "localhost";
	const key = instanceId ? `${cleanHost.toLowerCase()}~${instanceId}` : cleanHost.toLowerCase();
	return { remote, hostKey: session === "default" ? key : `${key}/${session}`, shortHost: cleanHost.split(".")[0] };
}

/** `<shortHost> · <space>` on a remote server (unless it already starts that way); plain on Local. */
export function formatSpaceHeader(spaceLabel, machine) {
	const clean = spaceLabel.trim();
	if (!machine?.remote || !machine.shortHost) return clean;
	if (!clean) return machine.shortHost;
	const prefix = `${machine.shortHost} · `;
	return clean.toLowerCase().startsWith(prefix.toLowerCase()) ? clean : `${prefix}${clean}`;
}

function formatSubagentLabel(item) {
	const name = item.name?.trim();
	const title = item.title?.trim();
	const agent = item.agent?.trim();
	if (name && agent && name !== agent) return `${name} (${agent})`;
	if (title && agent && title !== agent) return `${title} (${agent})`;
	return name || title || agent || item.key;
}

export function emptyTokens() {
	const tokens = { overlook_rank: null, overlook_space: null, overlook_state: null, overlook_row: null };
	for (let i = 1; i <= SUBAGENT_SLOT_COUNT; i++) tokens[`overlook_sub_${i}`] = null;
	return tokens;
}

/**
 * Sibling terminal panes worth inspecting: non-agent panes sharing a tab with an `idle`/`unknown` agent. Busy
 * agents already outrank sibling state, so `pane.process_info` is needed only for the pane ids returned here.
 */
export function siblingTerminalPanesToInspect(snapshot) {
	const agentPaneIds = new Set(snapshot.agents.map((a) => a.pane_id));
	const idleTabs = new Set();
	for (const agent of snapshot.agents) {
		if (agent.agent_status !== "blocked" && agent.agent_status !== "done" && agent.agent_status !== "working") {
			idleTabs.add(agent.tab_id);
		}
	}
	const byTab = new Map();
	for (const pane of snapshot.panes) {
		if (!idleTabs.has(pane.tab_id) || agentPaneIds.has(pane.pane_id)) continue;
		const list = byTab.get(pane.tab_id);
		if (list) list.push(pane.pane_id);
		else byTab.set(pane.tab_id, [pane.pane_id]);
	}
	return byTab;
}

/**
 * Orders agents Space -> Tab -> pane-in-layout and returns one token set per agent pane: `overlook_rank`
 * (`<0 Local | 1 remote>:<hostKey>:<6-digit index>`, the sort key, never rendered, so a multi-machine window keeps
 * Local first and each machine contiguous), the Space header on the first agent of each Space only (prefixed with the
 * host on a remote server), the state glyph, the row
 * label, and up to `SUBAGENT_SLOT_COUNT` indented `└` subagent rows (null tokens render as zero height).
 */
export function projectSidebarEntries(
	snapshot,
	{ siblingRunningTabs = new Set(), subagentsByPane = new Map(), machine = machineIdentity() } = {},
) {
	const rankPrefix = `${machine.remote ? 1 : 0}:${machine.hostKey}:`;
	const indexBy = (list, key) => new Map(list.map((item, idx) => [item[key], idx]));
	const workspaceOrder = indexBy(snapshot.workspaces, "workspace_id");
	const tabOrder = indexBy(snapshot.tabs, "tab_id");
	const workspaceLabels = new Map(snapshot.workspaces.map((ws) => [ws.workspace_id, ws.label?.trim() || ws.workspace_id]));
	const tabLabels = new Map(snapshot.tabs.map((tab) => [tab.tab_id, tab.label?.trim() || tab.tab_id]));

	const paneOrder = new Map();
	for (const layout of snapshot.layouts ?? []) {
		layout.panes.forEach((p, idx) => {
			if (!paneOrder.has(p.pane_id)) paneOrder.set(p.pane_id, idx);
		});
	}
	snapshot.panes.forEach((p, idx) => {
		if (!paneOrder.has(p.pane_id)) paneOrder.set(p.pane_id, 1_000 + idx);
	});

	const order = (map, id) => map.get(id) ?? 9_999;
	const sorted = [...snapshot.agents].sort(
		(a, b) =>
			order(workspaceOrder, a.workspace_id) - order(workspaceOrder, b.workspace_id) ||
			order(tabOrder, a.tab_id) - order(tabOrder, b.tab_id) ||
			order(paneOrder, a.pane_id) - order(paneOrder, b.pane_id),
	);

	const seenSpaces = new Set();
	return sorted.map((agent, index) => {
		const firstInSpace = !seenSpaces.has(agent.workspace_id);
		seenSpaces.add(agent.workspace_id);

		const state = resolveAgentState(agent.agent_status, siblingRunningTabs.has(agent.tab_id));
		const glyph = STATE_GLYPHS[state];
		const tabLabel = tabLabels.get(agent.tab_id) || agent.tab_id;
		const agentKind = (agent.display_agent || agent.name || agent.agent || "agent").trim();

		const tokens = {
			overlook_rank: `${rankPrefix}${String(index + 1).padStart(6, "0")}`,
			overlook_space: firstInSpace
				? clipToken(formatSpaceHeader(workspaceLabels.get(agent.workspace_id) || agent.workspace_id, machine))
				: null,
			overlook_state: firstInSpace ? glyph : `${ZWSP}  ${glyph}`,
			overlook_row: clipToken(formatAgentRowLabel(tabLabel, agentKind)),
		};

		const subs = subagentsByPane.get(agent.pane_id) ?? [];
		const overflow = subs.length > SUBAGENT_SLOT_COUNT;
		const visibleCount = overflow ? SUBAGENT_SLOT_COUNT - 1 : subs.length;
		for (let i = 1; i <= SUBAGENT_SLOT_COUNT; i++) {
			const sub = subs[i - 1];
			if (i <= visibleCount && sub) {
				tokens[`overlook_sub_${i}`] = `${ZWSP}  └ ${clipToken(formatSubagentLabel(sub), MAX_TOKEN_CHARS - 6)}`;
			} else if (overflow && i === SUBAGENT_SLOT_COUNT) {
				tokens[`overlook_sub_${i}`] = `${ZWSP}  └ +${subs.length - visibleCount} more running`;
			} else {
				tokens[`overlook_sub_${i}`] = null;
			}
		}

		return { paneId: agent.pane_id, workspaceId: agent.workspace_id, tabId: agent.tab_id, firstInSpace, state, tokens };
	});
}

// ---------------------------------------------------------------------------
// Fenced config.toml block (byte-preserving round trip)
// ---------------------------------------------------------------------------

function configBlock({ eol = "\n", preFenceTail } = {}) {
	const subRows = [];
	for (let i = 1; i <= SUBAGENT_SLOT_COUNT; i++) {
		subRows.push(`  [{ token = "$overlook_sub_${i}", fg = "#9399b2", dim = true }],`);
	}
	return [
		BLOCK_START,
		...(preFenceTail !== undefined ? [`${PRE_FENCE_TAIL_PREFIX}${JSON.stringify(preFenceTail)}`] : []),
		"[ui.sidebar.agents]",
		"row_gap = 0",
		"rows = [",
		'  [{ token = "$overlook_space", fg = "#89b4fa", bold = true }],',
		'  [{ token = "$overlook_state", fg = "#6c7086", rules = [',
		'    { contains = "!", fg = "#f38ba8", bold = true },',
		'    { contains = "✓", fg = "#a6e3a1", bold = true },',
		'    { contains = "●", fg = "#f9e2af", bold = true },',
		'    { contains = "▸", fg = "#89dceb", bold = true },',
		'    { contains = "○", fg = "#6c7086" }',
		'  ] }, "$overlook_row"],',
		...subRows,
		"]",
		BLOCK_END,
	].join(eol);
}

function locateFencedBlock(text) {
	const starts = [];
	const ends = [];
	let offset = 0;
	for (const line of text.split("\n")) {
		const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
		const trimmed = clean.trim();
		if (trimmed === BLOCK_START) starts.push(offset);
		if (trimmed === BLOCK_END) ends.push(offset + clean.length);
		offset += line.length + 1;
	}
	if (starts.length === 0 && ends.length === 0) return "absent";
	if (starts.length !== 1 || ends.length !== 1 || ends[0] <= starts[0]) return "damaged";
	return { start: starts[0], end: ends[0] };
}

function parsePreFenceTail(blockText) {
	for (const rawLine of blockText.split(/\r?\n/)) {
		const trimmed = rawLine.trim();
		if (!trimmed.startsWith(PRE_FENCE_TAIL_PREFIX)) continue;
		try {
			const parsed = JSON.parse(trimmed.slice(PRE_FENCE_TAIL_PREFIX.length));
			if (typeof parsed === "string" && /^\s*$/.test(parsed)) return parsed;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

/** Strips TOML comments and string interiors so table headers inside strings/comments never match. */
function stripTomlStringsAndComments(text) {
	let out = "";
	let i = 0;
	while (i < text.length) {
		const ch = text[i];
		if (text.startsWith('"""', i) || text.startsWith("'''", i)) {
			const quote = text.slice(i, i + 3);
			const close = text.indexOf(quote, i + 3);
			i = close === -1 ? text.length : close + 3;
			out += quote.slice(0, 2);
			continue;
		}
		if (ch === '"' || ch === "'") {
			i++;
			while (i < text.length && text[i] !== ch && text[i] !== "\n") i += ch === '"' && text[i] === "\\" ? 2 : 1;
			if (text[i] === ch) i++;
			out += ch + ch;
			continue;
		}
		if (ch === "#") {
			while (i < text.length && text[i] !== "\n") i++;
			continue;
		}
		out += ch;
		i++;
	}
	return out;
}

/** Whether `[ui.sidebar.agents]` (as a table or dotted key) is defined anywhere outside herdr-overlook's fence. */
export function hasForeignSidebarTable(text) {
	const loc = locateFencedBlock(text);
	const outside = typeof loc === "object" ? `${text.slice(0, loc.start)}\n${text.slice(loc.end)}` : loc === "absent" ? text : "";
	let currentTable = "";
	for (const rawLine of stripTomlStringsAndComments(outside).split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const header = /^\[\[?([^\][\]]+)\]\]?$/.exec(line);
		if (header) {
			currentTable = header[1].replace(/\s+/g, "");
			if (currentTable === "ui.sidebar.agents" || currentTable.startsWith("ui.sidebar.agents.")) return true;
			continue;
		}
		const keyMatch = /^([A-Za-z0-9_.\s-]+?)\s*=/.exec(line);
		if (keyMatch) {
			const dotted = keyMatch[1].replace(/\s+/g, "");
			const full = currentTable ? `${currentTable}.${dotted}` : dotted;
			if (full === "ui.sidebar.agents" || full.startsWith("ui.sidebar.agents.")) return true;
		}
	}
	return false;
}

function damagedError() {
	return new Error(`Refusing to edit config.toml: damaged ${BLOCK_START} / ${BLOCK_END} markers. Restore or clean them first.`);
}

/**
 * Adds (or refreshes) the fenced block. A new block records the file's trailing newlines in a `pre-fence-tail`
 * comment so `removeConfigBlock` can restore the original bytes exactly.
 */
export function applyConfigBlock(existingText) {
	const loc = locateFencedBlock(existingText);
	if (loc === "damaged") throw damagedError();
	if (hasForeignSidebarTable(existingText)) {
		throw new Error(
			"Refusing to edit config.toml: [ui.sidebar.agents] is already defined outside herdr-overlook's managed block. Remove that table (or the tool that added it) first.",
		);
	}
	const eol = existingText.includes("\r\n") ? "\r\n" : "\n";
	if (typeof loc === "object") {
		const current = existingText.slice(loc.start, loc.end);
		const preFenceTail = parsePreFenceTail(current);
		const block = configBlock({ eol, preFenceTail });
		if (current === block) return { text: existingText, changed: false };
		return { text: `${existingText.slice(0, loc.start)}${block}${existingText.slice(loc.end)}`, changed: true };
	}
	if (existingText.trim().length === 0) {
		return { text: `${configBlock({ eol, preFenceTail: existingText })}${eol}`, changed: true };
	}
	const preFenceTail = /([\r\n]*)$/.exec(existingText)?.[1] ?? "";
	const base = existingText.slice(0, existingText.length - preFenceTail.length);
	return { text: `${base}${eol}${eol}${configBlock({ eol, preFenceTail })}${eol}`, changed: true };
}

export function removeConfigBlock(existingText) {
	const loc = locateFencedBlock(existingText);
	if (loc === "absent") return { text: existingText, changed: false };
	if (loc === "damaged") throw damagedError();
	const eol = existingText.includes("\r\n") ? "\r\n" : "\n";
	const preFenceTail = parsePreFenceTail(existingText.slice(loc.start, loc.end));
	const cleanBefore = existingText.slice(0, loc.start).replace(/[\r\n]+$/, "");
	const cleanAfter = existingText.slice(loc.end).replace(/^\r?\n/, "");

	let joined;
	if (cleanAfter.trim().length === 0) {
		if (preFenceTail !== undefined) joined = `${cleanBefore}${preFenceTail}`;
		else joined = cleanBefore.length === 0 ? "" : `${cleanBefore}${eol}`;
	} else if (cleanBefore.trim().length === 0) {
		joined = cleanAfter.replace(/^[\r\n]+/, "");
	} else {
		joined = `${cleanBefore}${eol}${eol}${cleanAfter.replace(/^[\r\n]+/, "")}`;
	}
	return { text: joined, changed: joined !== existingText };
}
