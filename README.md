# herdr-overlook

A structured Agents sidebar for terminal [Herdr](https://herdr.dev) 0.9.5+. It runs on stock Herdr with no fork, no `npm install` and no build step.

```
agents                      spaces

[1] beta
  ○ · [1] proj › pi
[2] proj
  ● · [1] second · claude
    └ Proof sleeper (general-purpose)
  ▸ · [2] pi
  ○ · [2] pi
    └ e-scout (scout)
```

- **Space → Tab tree.** Each Space header appears once, above its agents in tab and split-pane order. The order holds across `pane.swap`, `tab.move` and `workspace.move`. Tab names from [herdr-automatic-rename](https://github.com/qu8n/herdr-automatic-rename) don't get a duplicate `· pi` suffix.
- **Five agent states:**

  | Glyph | Meaning |
  | --- | --- |
  | `!` | blocked |
  | `✓` | done, reply unread |
  | `●` | working |
  | `▸` | idle, but another terminal pane in the same tab is running a command or script |
  | `○` | quiet idle |

  `▸` goes back to `○` when the command exits or its pane closes.
- **Headless subagents** show as indented `└` rows under their parent agent while they run, and disappear when they finish or are stopped. Clicking one focuses the parent's pane.
  - **Claude Code** `Task`/`Agent` subagents, read from the session's `subagents/*.meta.json`.
  - **Pi** [pi-subagents](https://github.com/edxeth/pi-subagents) `background` helpers, read from their child session `.jsonl` files and the parent `pi` process's live child processes.

## Requirements

- Herdr 0.9.5 or newer, on macOS or Linux
- Node.js 18 or newer on `PATH` (the plugin is plain JavaScript using only Node's standard library)
- `ps`, which every macOS and Linux system has

## Install and enable

```sh
herdr plugin install KyleKilbride/herdr-overlook
herdr plugin action invoke enable --plugin herdr-overlook
```

Installing on its own changes nothing. `enable` does the following:

1. Backs up `config.toml` to `~/.config/herdr/herdr-overlook/backups/config.toml.before-overlook`.
2. Adds a fenced `[ui.sidebar.agents]` block between `# >>> herdr-overlook >>>` and `# <<< herdr-overlook <<<`.
3. Checks the result with `herdr config check`, and rolls back if the check fails.
4. Reloads the running server and switches the sidebar live, with no restart.

After a restart, the plugin's startup hook brings the sidebar back.

If `config.toml` already defines `[ui.sidebar.agents]` outside that fence (yours, or another tool's), `enable` refuses and changes nothing. Remove that table first.

## Actions

| Action | What it does |
| --- | --- |
| `enable` | Add the managed block and start the live tree |
| `toggle` | Switch between the structured tree and Herdr's native Agents panel |
| `refresh` | Reconcile the sidebar now |
| `disable` | Stop, clear the sidebar, and restore `config.toml` byte-for-byte as it was before `enable` |

Run any of them from Herdr's command palette, or as `herdr plugin action invoke <action> --plugin herdr-overlook`.

To remove the plugin entirely, run `disable`, then `herdr plugin uninstall herdr-overlook`.

## CLI

The same commands work from a clone, or from the installed plugin root (`herdr plugin list --json` shows `plugin_root`):

```sh
node bin/herdr-overlook.mjs enable|toggle|disable|refresh|status|help
```

The CLI targets the Herdr server in `HERDR_SOCKET_PATH`. Outside Herdr, it targets the default server, or the one named by `HERDR_SESSION`. It edits the config at `HERDR_CONFIG_PATH`, or `$XDG_CONFIG_HOME/herdr/config.toml` if that isn't set.

## How it works

A small reconciler daemon starts on `enable` and on Herdr startup, one per Herdr server. It:

- subscribes to Herdr's events, and checks again every 750 ms for sibling-pane commands, which emit no events;
- publishes `$overlook_*` tokens per agent pane with `pane.report_metadata`;
- sorts the Agents view on the never-rendered `$overlook_rank` token.

Quiet ticks spawn no subprocesses, apart from one `ps` every 5 seconds that checks whether the server is attached as a saved SSH machine.

**Several machines in one window.** Herdr sorts every connected machine's agents together on the selected machine's `$overlook_rank`. The rank is `<0|1>:<host>~<id>:<index>`. `<id>` is a random id written once to `herdr-overlook/instance-id`, so two servers that share a hostname such as `ubuntu` stay apart. A server counts as remote (`1`) while a saved-machine client is attached to it, that is, while `herdr [--session <name>] remote-client-bridge` for its session runs on that host as the same user. So Local stays on top, and each machine's Spaces stay together. Space headers from a remote server read `<host> · <space>`; Local headers stay plain.

**Pi helpers.** `pi` sets its process title, so its argv and environment can't be read. A helper is matched in four steps:

1. Its child `.jsonl` sits in the parent's session directory, with a header whose `parentSession` is the parent pane's session file.
2. Its latest `pi-subagents_launch_metadata` entry has `mode: "background"`.
3. The parent session hasn't yet recorded a `subagent_result` or `subagent_ping` for it.
4. A live `pi` child process of the parent `pi` started at its launch time.

**Bridged Pi panes.** Provider extensions such as `pi-claude-bridge` and `pi-antigravity-acp-provider` run a `claude` or ACP child inside Pi's pane, and its Herdr hooks can take over the pane. Herdr then shows the pane as `claude` with a status that stops following Pi, or keeps `pi` but swaps Pi's session for the bridge's. herdr-overlook recognises these panes: their terminal title starts with `π`, and a `pi` process runs in the pane. It then restores:

- the `pi` label;
- Pi's working state, read from its screen with Herdr's own Pi rules. "Done, unread" is tracked the way Herdr tracks it;
- Pi's session file, from the work token pi-subagents publishes on the pane. Background helper rows keep working.

### Known limitations

- Pi helpers launched with `session-mode: standalone` have no `parentSession`, so they don't appear.
- Pi helpers whose agent keeps its own `.pi/agent` directory write their session elsewhere, so they don't appear either.
- Bridged Pi panes never show `!`. Pi's blocked state reaches Herdr only through its own integration, whose reports the bridge's hooks override, and Herdr has no screen rule for it. Stock Pi and the bridges don't emit it.
- Helper rows on a bridged Pi pane need pi-subagents' work token, which is present while helpers are outstanding. They also need the pane's sessions directory to be `~/.pi/agent/sessions`, `$PI_CODING_AGENT_DIR/sessions`, or one already in use by a Pi pane Herdr detects normally.
- `▸` treats any non-shell foreground process in a sibling pane as running, including interactive tools such as editors.
- Up to 8 subagent rows show per agent. Beyond that, the last row reads `+N more running`.

## Development

```sh
node --test test/*.test.mjs
```

`test/e2e-pty.test.mjs` drives a real Herdr 0.9.5+ through a pseudo-terminal (`python3` with `pty`), and skips itself where either is missing. Everything it touches lives under one `/tmp` directory: `HOME`, every XDG dir, the Herdr config, and the Claude and Pi dirs. Its agents are stand-ins (`test/e2e-agent.cjs`) that report to Herdr the way the Pi and Claude Code integrations do, and leave the files and processes pi-subagents and Claude Code leave.

## License

MIT
