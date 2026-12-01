/** Test doubles: a Herdr socket server that records requests, and a `herdr` CLI stand-in for version and config check. */
import { readFileSync } from "node:fs";
import net from "node:net";

export async function startFakeHerdr(socketPath, { snapshot, processInfo = {}, screens = {} } = {}) {
	const state = { snapshot, processInfo, screens, calls: [] };
	const server = net.createServer((socket) => {
		let buf = "";
		socket.on("data", (chunk) => {
			buf += chunk;
			const nl = buf.indexOf("\n");
			if (nl < 0) return;
			const req = JSON.parse(buf.slice(0, nl));
			buf = buf.slice(nl + 1);
			state.calls.push({ method: req.method, params: req.params });
			const result = (() => {
				switch (req.method) {
					case "session.snapshot":
						return { type: "session_snapshot", snapshot: state.snapshot };
					case "pane.process_info":
						return { type: "pane_process_info", process_info: state.processInfo[req.params.pane_id] ?? { foreground_processes: [] } };
					case "pane.read":
						return { type: "pane_read", read: { text: state.screens[req.params.pane_id] ?? "" } };
					default:
						return { type: "ok" };
				}
			})();
			socket.write(`${JSON.stringify({ id: req.id, result })}\n`);
		});
	});
	await new Promise((resolve) => server.listen(socketPath, resolve));
	return {
		state,
		methods: () => state.calls.map((c) => c.method),
		callsOf: (method) => state.calls.filter((c) => c.method === method).map((c) => c.params),
		reset: () => {
			state.calls.length = 0;
		},
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}

/**
 * `herdr --version` and `herdr config check` as Herdr 0.9.5 answers them: unknown top-level keys are warnings that
 * still exit 1, and a line `BROKEN` stands in for a parse error.
 */
export function fakeHerdrExec(command, args, env) {
	if (args[0] === "--version") return { code: 0, stdout: "herdr 0.9.5\n", stderr: "" };
	if (args[0] === "config" && args[1] === "check") {
		let text = "";
		try {
			text = readFileSync(env.HERDR_CONFIG_PATH, "utf8");
		} catch {
			return { code: 0, stdout: "config: ok\n", stderr: "" };
		}
		const issues = [];
		for (const line of text.split(/\r?\n/)) {
			const unknown = /^(\w*_key)\s*=/.exec(line);
			if (unknown) issues.push(`unknown config key ${unknown[1]}; ignoring key`);
			if (line.trim() === "BROKEN") issues.push("config parse error: TOML parse error; using defaults");
		}
		return issues.length === 0
			? { code: 0, stdout: "config: ok\n", stderr: "" }
			: { code: 1, stdout: `config: issues found\n${issues.join("\n")}\n`, stderr: "" };
	}
	return { code: 0, stdout: "", stderr: "" };
}
