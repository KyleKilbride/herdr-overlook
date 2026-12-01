#!/usr/bin/env node
/** herdr-overlook plugin entrypoint and standalone CLI. */
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runDaemon } from "../lib/herdr.mjs";
import { disable, enable, ensureDaemon, refresh, status, toggle, USAGE } from "../lib/lifecycle.mjs";
import { resolvePaths } from "../lib/sidebar.mjs";

const entryPath = realpathSync(fileURLToPath(import.meta.url));
const command = process.argv[2]?.trim().toLowerCase() || "help";
const deps = { entryPath, log: (line) => console.log(line) };

const commands = {
	enable: () => enable(deps),
	toggle: () => toggle(deps),
	disable: () => disable(deps),
	refresh: () => refresh(deps),
	status: () => console.log(status(deps)),
	help: () => console.log(USAGE),
	"ensure-daemon": () => ensureDaemon(deps),
	daemon: () => runDaemon(resolvePaths()),
};

const run = commands[command === "-h" || command === "--help" ? "help" : command];
if (!run) {
	console.error(`Unknown command "${process.argv[2]}".\n${USAGE}`);
	process.exitCode = 2;
} else {
	try {
		await run();
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
