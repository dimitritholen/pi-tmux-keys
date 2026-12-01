import { readFileSync, rmSync } from "node:fs";
import { homedir, hostname, release, tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { type KeybindingsManager, matchesKey, type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const SHORTCUTS = ["alt+?", "alt+/"] as const;
const MAX_COLUMNS = 3;
const MIN_COLUMN_WIDTH = 56;
const MAX_COLUMN_WIDTH = 72;
const COLUMN_GAP = 4;

interface Binding {
	table: string;
	key: string;
	command: string;
	note?: string;
	group?: string;
	repeat: boolean;
	custom: boolean;
}

interface Env {
	os: string;
	ssh: boolean;
	terminal: string;
	inTmux: boolean;
	mac: boolean;
	ascii: boolean;
	metaHint?: string;
}

interface Sheet {
	source: "live" | "fallback";
	version?: string;
	versionNum: number;
	prefix: string;
	prefix2?: string;
	modeKeys: string;
	bindings: Binding[];
	env: Env;
}

const FALLBACK: Record<string, Record<string, [string, string][]>> = {
	prefix: {
		Sessions: [["d", "Detach the current client"], ["s", "Choose a session from a list"], ["$", "Rename current session"], ["(", "Switch to previous session"], [")", "Switch to next session"], ["L", "Switch to the last session"]],
		Windows: [["c", "Create a new window"], [",", "Rename current window"], ["&", "Kill current window"], ["n", "Select the next window"], ["p", "Select the previous window"], ["l", "Select the previously current window"], ["0-9", "Select window 0-9"], ["w", "Choose a window from a list"], ["f", "Search for a pane"], [".", "Move the current window"]],
		"Panes & layout": [["%", "Split window horizontally"], ['"', "Split window vertically"], ["o", "Select the next pane"], [";", "Move to the previously active pane"], ["Up", "Select the pane above"], ["Down", "Select the pane below"], ["Left", "Select the pane to the left"], ["Right", "Select the pane to the right"], ["x", "Kill the active pane"], ["z", "Zoom the active pane"], ["!", "Break pane to a new window"], ["q", "Display pane numbers"], ["{", "Swap the active pane with the pane above"], ["}", "Swap the active pane with the pane below"], ["Space", "Select next layout"], ["C-Up", "Resize the pane up"], ["C-Down", "Resize the pane down"], ["M-1", "Set the even-horizontal layout"], ["M-2", "Set the even-vertical layout"]],
		"Copy & paste": [["[", "Enter copy mode"], ["]", "Paste the most recent paste buffer"], ["#", "List all paste buffers"], ["=", "Choose a paste buffer from a list"]],
		Other: [[":", "Prompt for a command"], ["?", "List key bindings"], ["t", "Show a clock"], ["r", "Redraw the current client"], ["~", "Show messages"], ["C-z", "Suspend the current client"]],
	},
	"copy-mode-vi": {
		"Search & jump": [["/", "search-forward"], ["?", "search-backward"], ["n", "search-again"], ["N", "search-reverse"]],
		"Select & copy": [["Space", "begin-selection"], ["v", "rectangle-toggle"], ["Enter", "copy-selection-and-cancel"]],
		Move: [["h j k l", "cursor-left / down / up / right"], ["w b e", "next-word / previous-word / next-word-end"], ["g", "history-top"], ["G", "history-bottom"], ["C-u", "halfpage-up"], ["C-d", "halfpage-down"]],
		Other: [["q", "cancel"]],
	},
	"copy-mode": {
		"Search & jump": [["C-s", "search-forward-incremental"], ["C-r", "search-backward-incremental"]],
		"Select & copy": [["C-Space", "begin-selection"], ["M-w", "copy-selection-and-cancel"]],
		Move: [["M-<", "history-top"], ["M->", "history-bottom"]],
		Other: [["Escape", "cancel"]],
	},
};

const COMMAND_GROUPS: [string, RegExp][] = [
	["Sessions", /\b(new-session|switch-client|rename-session|detach-client|kill-session|choose-client|choose-session|attach-session)\b|^choose-tree\s.*-[A-Za-z]*s\b/],
	["Windows", /\b(new-window|select-window|next-window|previous-window|last-window|rename-window|kill-window|move-window|swap-window|find-window|link-window|unlink-window|rotate-window|choose-window)\b|^choose-tree\b/],
	["Panes & layout", /\b(split-window|select-pane|resize-pane|kill-pane|swap-pane|break-pane|join-pane|display-panes|last-pane|respawn-pane|select-layout|next-layout|previous-layout)\b/],
	["Copy & paste", /\b(copy-mode|paste-buffer|list-buffers|choose-buffer|delete-buffer|set-buffer)\b/],
];

const COPY_GROUPS: [string, RegExp][] = [
	["Search & jump", /search|jump/],
	["Select & copy", /select|copy|append|rectangle|pipe|mark|other-end/],
	["Move", /cursor|word|line|page|scroll|history|bracket|paragraph|indentation|goto|top|bottom|middle/],
];

const GROUP_ORDER = ["Sessions", "Windows", "Panes & layout", "Copy & paste", "Search & jump", "Select & copy", "Move", "Other", "Mouse"];

function parseVersion(v: string | undefined): number {
	const m = v?.match(/(\d+)\.(\d+)/);
	return m ? Number(m[1]) * 100 + Number(m[2]) : 9999;
}

function unescapeKey(key: string): string {
	return key.replace(/^\\(.)/, "$1");
}

function parseListKeys(out: string): Omit<Binding, "custom">[] {
	const bindings: Omit<Binding, "custom">[] = [];
	for (const line of out.split("\n")) {
		const m = line.match(/^bind-key\s+(-r\s+)?-[Tt]\s+(\S+)\s+(\S+)\s+(.*)$/);
		if (m) bindings.push({ repeat: !!m[1], table: m[2], key: unescapeKey(m[3]), command: m[4].trim() });
	}
	return bindings;
}

function detectEnv(clientTerm?: string): Env {
	const e = process.env;
	const wsl = process.platform === "linux" && (!!e.WSL_DISTRO_NAME || /microsoft/i.test(release()));
	const os =
		process.platform === "darwin"
			? "macOS"
			: process.platform === "win32"
				? "Windows"
				: wsl
					? `WSL${e.WSL_DISTRO_NAME ? ` (${e.WSL_DISTRO_NAME})` : ""}`
					: process.platform === "linux"
						? "Linux"
						: process.platform;
	const ssh = !!(e.SSH_CONNECTION || e.SSH_CLIENT || e.SSH_TTY);
	const termProgram = e.TERM_PROGRAM && !/^(tmux|screen)$/.test(e.TERM_PROGRAM) ? e.TERM_PROGRAM : undefined;
	const names: Record<string, string> = {
		"iTerm.app": "iTerm2",
		Apple_Terminal: "Terminal.app",
		vscode: "VS Code",
		ghostty: "Ghostty",
		WezTerm: "WezTerm",
		Hyper: "Hyper",
	};
	const terminal =
		(e.WT_SESSION && "Windows Terminal") ||
		(termProgram && (names[termProgram] ?? termProgram)) ||
		(e.LC_TERMINAL && (names[e.LC_TERMINAL] ?? e.LC_TERMINAL)) ||
		(e.KITTY_WINDOW_ID && "kitty") ||
		((e.ALACRITTY_WINDOW_ID || e.ALACRITTY_SOCKET) && "Alacritty") ||
		(e.KONSOLE_VERSION && "Konsole") ||
		(e.TERMINAL_EMULATOR === "JetBrains-JediTerm" && "JetBrains") ||
		(e.VTE_VERSION && "VTE (GNOME Terminal)") ||
		(e.TERM === "linux" && "Linux console") ||
		clientTerm ||
		e.TERM ||
		"unknown";
	const macTerminal = ["Terminal.app", "iTerm2"].includes(terminal);
	const mac = (process.platform === "darwin" && !ssh) || macTerminal;
	const ascii = e.TERM === "linux";
	const metaHints: Record<string, string> = {
		"Terminal.app": "Alt/Meta keys need Settings > Profiles > Keyboard > \"Use Option as Meta key\"",
		iTerm2: "Alt/Meta keys need Profiles > Keys > Left Option key: \"Esc+\"",
		"VS Code": "On macOS, Alt/Meta keys need \"terminal.integrated.macOptionIsMeta\": true",
	};
	return { os, ssh, terminal, inTmux: !!e.TMUX, mac, ascii, metaHint: mac ? metaHints[terminal] : undefined };
}

function parseConfigPrefix(): string {
	for (const file of [`${homedir()}/.tmux.conf`, `${process.env.XDG_CONFIG_HOME ?? `${homedir()}/.config`}/tmux/tmux.conf`]) {
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		const m = [...text.matchAll(/^\s*set(?:-option)?\s+(?:-\w+\s+)*prefix\s+["']?([^\s"']+)/gm)].pop();
		if (m) return m[1];
	}
	return "C-b";
}

async function loadSheet(pi: ExtensionAPI): Promise<Sheet> {
	const [versionRes, serverRes] = await Promise.all([pi.exec("tmux", ["-V"]), pi.exec("tmux", ["has-session"])]);
	const version = versionRes.code === 0 ? versionRes.stdout.trim() : undefined;
	const versionNum = parseVersion(version);

	if (serverRes.code !== 0) {
		return {
			source: "fallback",
			version,
			versionNum,
			prefix: parseConfigPrefix(),
			modeKeys: "vi",
			env: detectEnv(),
			bindings: Object.entries(FALLBACK).flatMap(([table, groups]) =>
				Object.entries(groups).flatMap(([group, keys]) =>
					keys.map(([key, note]) => ({ table, key, command: note, note, group, repeat: false, custom: false })),
				),
			),
		};
	}

	const defaultsSocket = join(tmpdir(), `pi-tmux-keys-${process.pid}`);
	const [liveRes, defaultsRes, termRes] = await Promise.all([
		pi.exec("tmux", ["show", "-gv", "prefix", ";", "show", "-gv", "prefix2", ";", "show", "-gwv", "mode-keys", ";", "list-keys"]),
		pi.exec("tmux", ["-S", defaultsSocket, "-f", "/dev/null", "start-server", ";", "list-keys"]),
		pi.exec("tmux", ["display", "-p", "#{client_termname}"]),
	]);
	rmSync(defaultsSocket, { force: true });
	const env = detectEnv(termRes.code === 0 ? termRes.stdout.trim() || undefined : undefined);

	const [prefix, prefix2, modeKeys, ...rest] = liveRes.stdout.split("\n");
	const defaults = new Set(parseListKeys(defaultsRes.code === 0 ? defaultsRes.stdout : "").map((b) => `${b.table} ${b.key} ${b.command}`));
	const parsed = parseListKeys(rest.join("\n"));
	const bindings: Binding[] = parsed.map((b) => ({ ...b, custom: defaults.size > 0 && !defaults.has(`${b.table} ${b.key} ${b.command}`) }));

	if (versionNum >= 301) {
		const tables = [...new Set(bindings.map((b) => b.table))];
		const notesRes = await pi.exec("tmux", tables.flatMap((t, i) => [...(i ? [";"] : []), "list-keys", "-N", "-P", `${t}\t`, "-T", t]));
		const notes = new Map<string, string>();
		for (const line of notesRes.stdout.split("\n")) {
			const m = line.match(/^([^\t]+)\t(\S+)\s+(.+)$/);
			if (m) notes.set(`${m[1]} ${m[2]}`, m[3].trim());
		}
		for (const b of bindings) b.note = notes.get(`${b.table} ${b.key}`);
	}

	return {
		source: "live",
		version,
		versionNum,
		prefix: prefix.trim(),
		prefix2: prefix2?.trim() && prefix2.trim() !== "None" ? prefix2.trim() : undefined,
		modeKeys: modeKeys?.trim() || "emacs",
		env,
		bindings,
	};
}

function formatKey(key: string, env: Env): string {
	const names: Record<string, string> = env.ascii
		? { PPage: "PgUp", NPage: "PgDn", BSpace: "Backspace", DC: "Delete", IC: "Insert", Escape: "Esc" }
		: { Up: "↑", Down: "↓", Left: "←", Right: "→", PPage: "PgUp", NPage: "PgDn", BSpace: "⌫", DC: "Del", IC: "Ins", Escape: "Esc", Enter: "↵" };
	const mods: Record<string, string> = env.mac ? { C: "⌃", M: "⌥", S: "⇧" } : { C: "Ctrl+", M: "Alt+", S: "Shift+" };
	const m = key.match(/^((?:[CMS]-)*)(.+)$/)!;
	const modText = [...m[1].matchAll(/([CMS])-/g)].map((x) => mods[x[1]]).join("");
	const base = names[m[2]] ?? m[2];
	return modText + (m[1] === "C-" && /^[a-z]$/.test(base) ? base.toUpperCase() : base);
}

function describe(b: Binding, versionNum: number): string {
	if (b.note) return b.note;
	const cmd = versionNum >= 204 ? b.command.replace(/^send-keys -F?X /, "") : b.command;
	return cmd.replace(/\s+/g, " ");
}

function groupOf(b: Binding, sheet: Sheet): string {
	if (b.group) return b.group;
	if (/^([CMS]-)*(Mouse|Wheel|DoubleClick|TripleClick|SecondClick)/.test(b.key)) return "Mouse";
	const copyTable = /copy/.test(b.table);
	const text = copyTable ? describe({ ...b, note: undefined }, sheet.versionNum) : b.command;
	for (const [name, re] of copyTable ? COPY_GROUPS : COMMAND_GROUPS) if (re.test(text)) return name;
	return "Other";
}

function tableOrder(sheet: Sheet): string[] {
	const tables = [...new Set(sheet.bindings.map((b) => b.table))];
	const activeCopy = sheet.modeKeys === "vi" ? ["copy-mode-vi", "vi-copy"] : ["copy-mode", "emacs-copy"];
	const rank = (t: string) =>
		t === "prefix" ? 0 : t === "root" ? 1 : activeCopy.includes(t) ? 2 : /copy|edit|choice/.test(t) ? 4 : 3;
	return tables.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

class TmuxKeysPanel {
	private tab = 0;
	private top = 0;
	private readonly tables: string[];

	constructor(
		private readonly sheet: Sheet,
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly keybindings: KeybindingsManager,
		private readonly close: () => void,
	) {
		this.tables = tableOrder(sheet);
	}

	private viewportHeight(): number {
		return Math.max(5, Math.floor(this.tui.terminal.rows * 0.85) - 9);
	}

	handleInput(data: string): void {
		const page = this.viewportHeight();
		if (SHORTCUTS.some((k) => matchesKey(data, k)) || data === "q" || this.keybindings.matches(data, "tui.select.cancel")) {
			this.close();
			return;
		}
		if (matchesKey(data, "right") || matchesKey(data, "tab")) {
			this.tab = (this.tab + 1) % this.tables.length;
			this.top = 0;
		} else if (matchesKey(data, "left") || matchesKey(data, "shift+tab")) {
			this.tab = (this.tab - 1 + this.tables.length) % this.tables.length;
			this.top = 0;
		} else if (this.keybindings.matches(data, "tui.select.up")) this.top--;
		else if (this.keybindings.matches(data, "tui.select.down")) this.top++;
		else if (this.keybindings.matches(data, "tui.select.pageUp")) this.top -= page;
		else if (this.keybindings.matches(data, "tui.select.pageDown")) this.top += page;
		else if (matchesKey(data, "home")) this.top = 0;
		else if (matchesKey(data, "end")) this.top = Number.MAX_SAFE_INTEGER;
		else return;
		this.tui.requestRender();
	}

	private bodyLines(width: number): string[] {
		const { sheet, theme: th } = this;
		const table = this.tables[this.tab];
		const rows = sheet.bindings.filter((b) => b.table === table);
		const prefixText = table === "prefix" ? `${formatKey(sheet.prefix, sheet.env)} ` : "";
		const keyWidth = Math.min(28, Math.max(...rows.map((b) => visibleWidth(prefixText + formatKey(b.key, sheet.env)))) + 2);
		const groups = new Map<string, Binding[]>();
		for (const b of rows) {
			const g = groupOf(b, sheet);
			groups.set(g, [...(groups.get(g) ?? []), b]);
		}
		const columnCount = Math.max(1, Math.min(MAX_COLUMNS, Math.floor((width + COLUMN_GAP) / (MIN_COLUMN_WIDTH + COLUMN_GAP))));
		const colWidth = Math.floor((width - COLUMN_GAP * (columnCount - 1)) / columnCount);
		const blocks = [...groups.keys()]
			.sort((a, b) => GROUP_ORDER.indexOf(a) - GROUP_ORDER.indexOf(b))
			.map((name) => [
				th.fg("accent", th.bold(name)),
				...groups.get(name)!.map((b) => {
					const key = formatKey(b.key, sheet.env);
					const marks = (b.custom ? th.fg("warning", "●") : " ") + (b.repeat ? th.fg("muted", sheet.env.ascii ? "r" : "↻") : " ");
					const desc = b.note ? th.fg("text", describe(b, sheet.versionNum)) : th.fg("muted", describe(b, sheet.versionNum));
					const pad = " ".repeat(Math.max(1, keyWidth - visibleWidth(prefixText + key)));
					return truncateToWidth(`${marks} ${th.fg("dim", prefixText)}${th.fg("success", key)}${pad}${desc}`, colWidth);
				}),
			]);

		const span = (from: number, to: number) => blocks.slice(from, to).reduce((n, block) => n + block.length + 1, -1);
		let best = { height: Number.POSITIVE_INFINITY, cuts: [] as number[] };
		const search = (start: number, left: number, cuts: number[], height: number) => {
			if (left === 1) {
				const total = Math.max(height, span(start, blocks.length));
				if (total < best.height) best = { height: total, cuts };
				return;
			}
			for (let cut = start + 1; cut < blocks.length; cut++) search(cut, left - 1, [...cuts, cut], Math.max(height, span(start, cut)));
		};
		search(0, Math.min(columnCount, blocks.length), [], 0);
		const columns = [0, ...best.cuts].map((start, i, starts) =>
			blocks.slice(start, starts[i + 1] ?? blocks.length).flatMap((block, j) => (j ? ["", ...block] : block)),
		);

		return Array.from({ length: best.height }, (_, i) =>
			columns.map((c) => (c[i] ?? "") + " ".repeat(Math.max(0, colWidth - visibleWidth(c[i] ?? "")))).join(" ".repeat(COLUMN_GAP)),
		);
	}

	render(width: number): string[] {
		const { sheet, theme: th } = this;
		const ascii = sheet.env.ascii;
		const [h, v, tl, tr, bl, br] = ascii ? ["-", "|", "+", "+", "+", "+"] : ["─", "│", "╭", "╮", "╰", "╯"];
		const inner = width - 4;
		const row = (s: string) => {
			const t = truncateToWidth(s, inner);
			return `${th.fg("border", v)} ${t}${" ".repeat(Math.max(0, inner - visibleWidth(t)))} ${th.fg("border", v)}`;
		};
		const env = sheet.env;
		const prefixText = formatKey(sheet.prefix, env) + (sheet.prefix2 ? ` / ${formatKey(sheet.prefix2, env)}` : "");
		const sourceText =
			sheet.source === "live"
				? th.fg("success", "live")
				: th.fg("warning", sheet.version ? "tmux not running: default bindings" : "tmux not found: default bindings");
		const platform = `${env.os}${env.ssh ? ` via SSH (${hostname()})` : ", local"}`;
		const info = [
			`${sheet.version ?? "tmux ?"} · ${sourceText} · prefix ${th.fg("accent", prefixText)} · mode-keys ${sheet.modeKeys}`,
			th.fg("dim", `${platform} · terminal: ${env.terminal}${env.inTmux ? " (inside tmux)" : ""}`),
		];

		const tabs = this.tables
			.map((t, i) => {
				const label = t === "prefix" ? `prefix (${formatKey(sheet.prefix, env)})` : t;
				return i === this.tab ? th.fg("accent", th.bold(`[${label}]`)) : th.fg("muted", ` ${label} `);
			})
			.join(" ");

		const body = this.bodyLines(inner);
		const height = Math.min(this.viewportHeight(), body.length);
		this.top = Math.max(0, Math.min(this.top, body.length - height));
		const visible = body.slice(this.top, this.top + height);

		const hasCustom = sheet.bindings.some((b) => b.custom);
		const hasMeta = sheet.bindings.some((b) => b.table === this.tables[this.tab] && /M-/.test(b.key));
		const legend = [
			hasCustom ? `${th.fg("warning", "●")} custom` : "",
			`${ascii ? "r" : "↻"} repeatable`,
			sheet.env.ssh ? "keys are typed on your SSH client" : "",
			hasMeta && env.metaHint ? th.fg("warning", env.metaHint) : "",
		].filter(Boolean);
		const scroll = body.length > height ? ` ${this.top + 1}-${Math.min(body.length, this.top + height)}/${body.length}` : "";
		const title = ` tmux shortcuts${scroll} `;

		return [
			th.fg("borderAccent", `${tl}${h}${title}${h.repeat(Math.max(0, width - 3 - visibleWidth(title)))}${tr}`),
			...info.map(row),
			row(tabs),
			row(th.fg("border", h.repeat(inner))),
			...visible.map(row),
			row(th.fg("dim", legend.join(" · "))),
			row(th.fg("dim", `←/→ tab table · ↑/↓ PgUp/PgDn scroll · ${formatKey("M-/", env)} / Esc / q close`)),
			th.fg("borderAccent", `${bl}${h.repeat(width - 2)}${br}`),
		];
	}

	invalidate(): void {}
}

export default function (pi: ExtensionAPI) {
	let closePanel: (() => void) | undefined;

	const toggle = async (ctx: ExtensionContext) => {
		if (closePanel) {
			closePanel();
			return;
		}
		if (ctx.mode !== "tui") {
			ctx.ui.notify("tmux shortcuts panel requires interactive mode", "error");
			return;
		}
		const sheet = await loadSheet(pi);
		await ctx.ui.custom<void>(
			(tui, theme, keybindings, done) => {
				closePanel = () => {
					closePanel = undefined;
					done();
				};
				return new TmuxKeysPanel(sheet, tui, theme, keybindings, closePanel);
			},
			{ overlay: true, overlayOptions: () => ({
				anchor: "center",
				width: Math.min(Math.floor(process.stdout.columns * 0.9), MAX_COLUMNS * (MAX_COLUMN_WIDTH + COLUMN_GAP) - COLUMN_GAP + 4),
				minWidth: 60,
				maxHeight: "90%",
			}), },
		);
		closePanel = undefined;
	};

	for (const key of SHORTCUTS) pi.registerShortcut(key, { description: "Toggle tmux shortcuts panel", handler: toggle });
	pi.registerCommand("tmux-keys", { description: "Toggle tmux shortcuts panel", handler: async (_args, ctx) => toggle(ctx) });
}
