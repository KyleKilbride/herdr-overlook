// Agent stand-in for the e2e test. It speaks to Herdr the way Pi's and Claude Code's Herdr integrations do, and
// leaves the same files and processes pi-subagents and Claude Code leave, without running a model.
//
//   pi     <session.jsonl> <state> [helper:<name>:<secs>]   stock Pi (herdr:pi reports; optional background helper)
//   claude <session-id>    <state> [sub:<description>:<secs>] Claude Code (herdr:claude; optional Task subagent)
//   bridged <session.jsonl> <working-secs> <helper-secs>      Pi whose provider bridge runs a `claude` child that takes
//                                                            over the pane (no herdr:pi reports, as when Pi lost them)
// <state>: idle | working | blocked | done (working, then idle).
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

const [kind, ref, state, extra] = process.argv.slice(2);
if (kind !== "claude") process.title = "pi"; // Pi retitles itself, which hides its argv
let seq = 100;
const send = (method, params) =>
	new Promise((resolve) => {
		const s = net.createConnection(process.env.HERDR_SOCKET_PATH, () =>
			s.write(`${JSON.stringify({ id: String(++seq), method, params: { pane_id: process.env.HERDR_PANE_ID, ...params } })}\n`),
		);
		s.on("data", () => (s.destroy(), resolve(true)));
		s.on("error", () => (s.destroy(), resolve(false)));
	});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const line = (obj) => `${JSON.stringify(obj)}\n`;
const iso = () => new Date().toISOString();

// Pi-subagents background helper: child .jsonl next to the parent (parentSession + launch metadata), a child process
// titled `pi` whose parent is this process, and a subagent_result in the parent session when it finishes.
function piHelper(parentFile, name, secs) {
	const child = path.join(path.dirname(parentFile), `${Date.now()}_${name}.jsonl`);
	fs.writeFileSync(
		child,
		line({ type: "session", version: 3, id: name, timestamp: iso(), cwd: process.cwd(), parentSession: parentFile }) +
			line({ type: "custom", customType: "pi-subagents_launch_metadata", data: { version: 1, timestamp: iso(), name, agent: "scout", mode: "background" } }),
	);
	// Detached, as pi-subagents launches background helpers: its own process group, so not in the pane's foreground.
	const proc = spawn(process.execPath, ["-e", `process.title = "pi"; setTimeout(() => {}, ${secs * 1000})`], { stdio: "ignore", detached: true });
	proc.on("exit", () =>
		fs.appendFileSync(parentFile, line({ type: "custom_message", customType: "subagent_result", details: { sessionFile: child }, timestamp: iso() })),
	);
	return child;
}

async function reportStates(source, agent, session) {
	const sessionParams = agent === "pi" ? { agent_session_path: session } : { agent_session_id: session };
	const report = (s) => send("pane.report_agent", { source, agent, state: s, seq: ++seq, ...sessionParams });
	for (const delay of [80, 300, 600]) {
		await wait(delay);
		await send("pane.report_agent_session", { source, agent, seq: ++seq, session_start_source: "startup", ...sessionParams });
		await report(state === "done" ? "working" : state);
	}
	if (state === "done") {
		for (const delay of [800, 600]) await wait(delay).then(() => report("idle"));
	}
}

async function main() {
	if (kind === "pi") {
		fs.mkdirSync(path.dirname(ref), { recursive: true });
		fs.writeFileSync(ref, line({ type: "session", version: 3, id: "parent", timestamp: iso(), cwd: process.cwd() }));
		await reportStates("herdr:pi", "pi", ref);
		const [tag, name, secs] = (extra ?? "").split(":");
		if (tag === "helper") piHelper(ref, name, Number(secs));
	} else if (kind === "claude") {
		await reportStates("herdr:claude", "claude", ref);
		const [tag, description, secs] = (extra ?? "").split(":");
		if (tag === "sub") {
			const slug = process.cwd().replace(/[^a-zA-Z0-9-]/g, "-");
			const dir = path.join(process.env.CLAUDE_CONFIG_DIR, "projects", slug, ref, "subagents");
			fs.mkdirSync(dir, { recursive: true });
			const meta = path.join(dir, "agent-e2e1.meta.json");
			const body = { agentType: "Explore", description, requestShape: "background" };
			fs.writeFileSync(meta, JSON.stringify(body));
			setTimeout(() => fs.writeFileSync(meta, JSON.stringify({ ...body, finished: true })), Number(secs) * 1000);
		}
	} else if (kind === "bridged") {
		const workingMs = Number(state) * 1000;
		fs.mkdirSync(path.dirname(ref), { recursive: true });
		fs.writeFileSync(ref, line({ type: "session", version: 3, id: "bridged", timestamp: iso(), cwd: process.cwd() }));
		process.stdout.write("\x1b]0;π - bridged\x07\x1b[2J\x1b[H\n\n ⠋ Working\n\n >\n");
		// The provider bridge's Claude Code child: a process named `claude` in Pi's foreground process group.
		spawn(process.env.E2E_BRIDGE_CLAUDE, [String(Number(state) + 120)], { stdio: "ignore" });
		await wait(500);
		// What Claude Code's SessionStart hook sends from inside that child.
		await send("pane.report_agent_session", {
			source: "herdr:claude",
			agent: "claude",
			seq: Date.now() * 1_000_000, // the hook's time.time_ns()
			agent_session_id: "bridge-e2e-uuid",
			session_start_source: "startup",
		});
		// pi-subagents' work token: sha256(session file) while delegated work is outstanding.
		const hash = crypto.createHash("sha256").update(ref, "utf8").digest("base64url");
		const token = () =>
			send("pane.report_metadata", { source: "pi-subagents:work-v1", ttl_ms: 30_000, tokens: { pi_subagents_work_v1: `${hash}:1:${Date.now() + 30_000}` } });
		await token();
		const timer = setInterval(token, 10_000);
		piHelper(ref, "bridge-scout", Number(extra));
		setTimeout(() => {
			process.stdout.write("\x1b[2J\x1b[H\n\n Done.\n\n >\n");
			clearInterval(timer);
		}, workingMs);
	}
	setInterval(() => {}, 60_000);
}

main();
