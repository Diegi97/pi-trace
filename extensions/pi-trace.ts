/**
 * pi-trace — Compact Trajectory Extension for Pi
 *
 * Replaces Pi's large boxed multi-line tool previews with a crisp, Claude Code /
 * Codex-inspired compact trajectory that works with Pi's TUI architecture:
 *
 * - Uses `pi.registerToolRenderer` with `renderShell: "self"` so it covers every
 *   tool (built-in, MCP, and extension tools) without overriding tool execution.
 * - Stacks consecutive tool calls tightly with zero blank lines between siblings.
 * - Shows 1-line summaries (file paths, diff +N/-M stats, line/match counts,
 *   durations), live 1-line tail preview while bash runs, and concise 1-2 line
 *   error snippets on failure.
 * - Updates Pi's embedded editor-border working status with live tool progress
 *   and elapsed time (zero extra vertical lines).
 * - Preserves full native Pi rendering (diffs, syntax highlighting, boxes) when
 *   you click any tool/group or press Ctrl+O.
 * - Supports three modes via `/trace [compact|minimal|off]`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
	Theme,
	ToolRenderContext,
	ToolRenderResultOptions,
	ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Box, type Component, Container, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

type CompactMode = "compact" | "minimal" | "off";

interface ToolResultData {
	content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
	details?: any;
}

interface ToolRecord {
	toolCallId: string;
	toolName: string;
	args: Record<string, any>;
	cwd: string;
	outputPad: number;
	executionStarted: boolean;
	argsComplete: boolean;
	isPartial: boolean;
	isError: boolean;
	durationMs?: number;
	startedAt?: number;
	result?: ToolResultData;
	hasImage: boolean;
	expanded: boolean;
	invalidate?: () => void;
}

interface ToolGroup {
	id: string;
	memberIds: string[];
}

interface WrapperState {
	fallbackState: Record<string, any>;
	fallbackCallComponent?: Component;
	fallbackResultComponent?: Component;
	nativeBox?: Box;
	compactComponent?: CompactGroupComponent;
}

interface ConfigFile {
	mode?: CompactMode;
}

const CONFIG_PATH = path.join(os.homedir(), ".pi", "agent", "pi-trace.json");
const EXPLORATION_TOOLS = new Set([
	"read",
	"grep",
	"find",
	"ls",
	"web_search_exa",
	"web_fetch_exa",
	"tool_search",
]);

function loadSavedMode(): CompactMode {
	try {
		const raw = fs.readFileSync(CONFIG_PATH, "utf-8");
		const parsed = JSON.parse(raw) as ConfigFile;
		if (parsed.mode === "compact" || parsed.mode === "minimal" || parsed.mode === "off") {
			return parsed.mode;
		}
	} catch {
		// Default to compact
	}
	return "compact";
}

function saveMode(mode: CompactMode): void {
	try {
		fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
		fs.writeFileSync(CONFIG_PATH, `${JSON.stringify({ mode }, null, 2)}\n`, "utf-8");
	} catch {
		// Ignore persistence failures
	}
}

function shortenPath(rawPath: string, cwd: string): string {
	if (!rawPath) return "";
	let p = rawPath.replace(/^@/, "");
	if (cwd && path.isAbsolute(p)) {
		const rel = path.relative(cwd, p);
		if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
			p = rel;
		}
	}
	const home = os.homedir();
	if (p === home) return "~";
	if (p.startsWith(`${home}${path.sep}`)) {
		p = `~${p.slice(home.length)}`;
	}
	return p;
}

function singleLine(text: string): string {
	return text.replace(/\r?\n+/g, " ↵ ").replace(/\s+/g, " ").trim();
}

function formatDuration(ms: number | undefined): string {
	if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const secs = ms / 1000;
	if (secs < 60) return `${secs < 10 ? secs.toFixed(1) : Math.round(secs)}s`;
	const mins = Math.floor(secs / 60);
	const rem = Math.round(secs % 60);
	return `${mins}m${rem > 0 ? `${rem}s` : ""}`;
}

function formatLiveElapsed(ms: number): string {
	if (!Number.isFinite(ms) || ms < 1000) return "";
	const totalSecs = Math.floor(ms / 1000);
	if (totalSecs < 60) return `${totalSecs}s`;
	const mins = Math.floor(totalSecs / 60);
	const rem = totalSecs % 60;
	return `${mins}m${rem > 0 ? `${rem}s` : ""}`;
}

function getResultText(result?: ToolResultData): string {
	if (!result?.content) return "";
	return result.content
		.filter((c) => c.type === "text" && typeof c.text === "string")
		.map((c) => c.text ?? "")
		.join("\n");
}

function hasResultImage(result?: ToolResultData): boolean {
	if (!result?.content) return false;
	return result.content.some((c) => c.type === "image");
}

function countEditDiffStats(record: ToolRecord): { added: number; removed: number } | undefined {
	const details = record.result?.details;
	const patch: string | undefined = typeof details?.patch === "string" ? details.patch : undefined;
	const diff: string | undefined = typeof details?.diff === "string" ? details.diff : undefined;
	const source = patch || diff;
	if (source) {
		let added = 0;
		let removed = 0;
		for (const line of source.split("\n")) {
			if (line.startsWith("+") && !line.startsWith("+++")) added++;
			else if (line.startsWith("-") && !line.startsWith("---")) removed++;
		}
		return { added, removed };
	}

	const edits = Array.isArray(record.args?.edits)
		? record.args.edits
		: typeof record.args?.oldText === "string" && typeof record.args?.newText === "string"
			? [{ oldText: record.args.oldText, newText: record.args.newText }]
			: undefined;
	if (edits && edits.length > 0) {
		let added = 0;
		let removed = 0;
		for (const e of edits) {
			if (typeof e?.oldText === "string") removed += e.oldText.split("\n").length;
			if (typeof e?.newText === "string") added += e.newText.split("\n").length;
		}
		return { added, removed };
	}
	return undefined;
}

function friendlyToolName(toolName: string): string {
	switch (toolName) {
		case "read":
			return "Read";
		case "edit":
			return "Edit";
		case "write":
			return "Write";
		case "bash":
			return "Bash";
		case "powershell":
			return "Shell";
		case "grep":
			return "Grep";
		case "find":
			return "Find";
		case "ls":
			return "List";
		case "web_search_exa":
			return "Search";
		case "web_fetch_exa":
			return "Fetch";
		case "codemode":
			return "Code";
		case "tool_search":
			return "ToolSearch";
		default:
			if (toolName.startsWith("mcp__")) {
				const parts = toolName.slice(5).split("__");
				if (parts.length >= 2) {
					return `${parts[0]}/${parts.slice(1).join("_")}`;
				}
			}
			return toolName;
	}
}

function extractGenericTarget(args: Record<string, any> | undefined, cwd: string): string {
	if (!args || typeof args !== "object") return "";
	if (typeof args.query === "string" && args.query.trim()) {
		return `"${singleLine(args.query)}"`;
	}
	if (typeof args.url === "string" && args.url.trim()) {
		return singleLine(args.url);
	}
	if (Array.isArray(args.urls) && args.urls.length > 0) {
		const first = typeof args.urls[0] === "string" ? singleLine(args.urls[0]) : "";
		return args.urls.length > 1 ? `${first} (+${args.urls.length - 1})` : first;
	}
	for (const key of ["path", "file_path", "filePath"]) {
		if (typeof args[key] === "string" && args[key].trim()) {
			return shortenPath(args[key], cwd);
		}
	}
	for (const key of ["command", "cmd", "pattern", "code", "prompt", "name", "title", "id"]) {
		if (typeof args[key] === "string" && args[key].trim()) {
			return singleLine(args[key]);
		}
	}
	for (const value of Object.values(args)) {
		if (typeof value === "string" && value.trim()) {
			return singleLine(value);
		}
	}
	return "";
}

function formatToolTarget(record: ToolRecord): { text: string; color: "accent" | "text" | "muted" } {
	const args = record.args ?? {};
	switch (record.toolName) {
		case "read": {
			const raw = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : "";
			let display = shortenPath(raw, record.cwd) || "...";
			const offset = typeof args.offset === "number" ? args.offset : undefined;
			const limit = typeof args.limit === "number" ? args.limit : undefined;
			if (offset !== undefined || limit !== undefined) {
				const start = offset ?? 1;
				display += limit !== undefined ? `:${start}-${start + limit - 1}` : `:${start}+`;
			}
			return { text: display, color: "accent" };
		}
		case "edit":
		case "write": {
			const raw = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : "";
			return { text: shortenPath(raw, record.cwd) || "...", color: "accent" };
		}
		case "bash":
		case "powershell": {
			const cmd = typeof args.command === "string" ? singleLine(args.command) : "...";
			return { text: cmd || "...", color: "text" };
		}
		case "grep": {
			const pattern = typeof args.pattern === "string" ? singleLine(args.pattern) : "";
			const p = typeof args.path === "string" && args.path ? shortenPath(args.path, record.cwd) : "";
			const glob = typeof args.glob === "string" && args.glob ? ` (${args.glob})` : "";
			const parts = [pattern ? `"${pattern}"` : "..."];
			if (p) parts.push(`in ${p}`);
			return { text: `${parts.join(" ")}${glob}`, color: "accent" };
		}
		case "find": {
			const pattern = typeof args.pattern === "string" ? singleLine(args.pattern) : "";
			const p = typeof args.path === "string" && args.path ? shortenPath(args.path, record.cwd) : "";
			const parts = [pattern || "*"];
			if (p) parts.push(`in ${p}`);
			return { text: parts.join(" "), color: "accent" };
		}
		case "ls": {
			const p = typeof args.path === "string" && args.path ? shortenPath(args.path, record.cwd) : ".";
			return { text: p, color: "accent" };
		}
		default: {
			const target = extractGenericTarget(args, record.cwd);
			return { text: target, color: "muted" };
		}
	}
}

function formatToolMeta(record: ToolRecord, theme: Theme): string {
	const isDone = !record.isPartial && record.result !== undefined;

	if (!isDone) {
		const elapsed = record.startedAt ? formatLiveElapsed(Date.now() - record.startedAt) : "";
		if (!record.executionStarted && !record.argsComplete) {
			return theme.fg("dim", "…");
		}
		return elapsed ? theme.fg("dim", elapsed) : theme.fg("dim", "running");
	}

	const rawText = getResultText(record.result);
	const dur = record.durationMs !== undefined && record.durationMs >= 200 ? formatDuration(record.durationMs) : "";
	const durSuffix = dur ? theme.fg("dim", ` · ${dur}`) : "";

	if (record.isError) {
		if (record.toolName === "bash" || record.toolName === "powershell") {
			const exitMatch = rawText.match(/exit(?:ed with)? code[: ]+(\d+)/i);
			const exitLabel = exitMatch ? `exit ${exitMatch[1]}` : "failed";
			return theme.fg("error", exitLabel) + durSuffix;
		}
		return theme.fg("error", "error") + durSuffix;
	}

	switch (record.toolName) {
		case "read": {
			if (record.hasImage) return theme.fg("dim", "image") + durSuffix;
			const details = record.result?.details;
			const trimmed = rawText.trimEnd();
			const lines = trimmed ? trimmed.split("\n").length : 0;
			if (details?.truncation?.truncated && typeof details.truncation.totalLines === "number") {
				return (
					theme.fg("dim", `${details.truncation.outputLines}/${details.truncation.totalLines} lines`) + durSuffix
				);
			}
			return theme.fg("dim", lines === 1 ? "1 line" : `${lines} lines`) + durSuffix;
		}
		case "edit": {
			const stats = countEditDiffStats(record);
			if (stats && (stats.added > 0 || stats.removed > 0)) {
				const parts: string[] = [];
				if (stats.added > 0) parts.push(theme.fg("success", `+${stats.added}`));
				if (stats.removed > 0) parts.push(theme.fg("error", `-${stats.removed}`));
				return parts.join(" ") + durSuffix;
			}
			return theme.fg("dim", "applied") + durSuffix;
		}
		case "write": {
			const content = typeof record.args?.content === "string" ? record.args.content : "";
			const lines = content ? content.split("\n").length : 0;
			return theme.fg("dim", lines > 0 ? `${lines} lines` : "written") + durSuffix;
		}
		case "bash":
		case "powershell": {
			const lines = rawText
				.split("\n")
				.map((l) => l.trim())
				.filter(Boolean);
			const durText = record.durationMs !== undefined && record.durationMs >= 100 ? formatDuration(record.durationMs) : "";
			const parts: string[] = [];
			if (lines.length > 0) {
				parts.push(theme.fg("dim", lines.length === 1 ? "1 line" : `${lines.length} lines`));
			} else {
				parts.push(theme.fg("success", "✓"));
			}
			if (durText) parts.push(theme.fg("dim", durText));
			return parts.join(theme.fg("dim", " · "));
		}
		case "grep": {
			const trimmed = rawText.trim();
			if (!trimmed || /^no matches/i.test(trimmed)) {
				return theme.fg("dim", "0 matches") + durSuffix;
			}
			const count = trimmed.split("\n").filter((l) => l.trim() && !l.startsWith("[")).length;
			const capped = record.result?.details?.matchLimitReached ? "+" : "";
			return theme.fg("dim", `${count}${capped} ${count === 1 ? "match" : "matches"}`) + durSuffix;
		}
		case "find": {
			const trimmed = rawText.trim();
			if (!trimmed || /^no files/i.test(trimmed)) {
				return theme.fg("dim", "0 files") + durSuffix;
			}
			const count = trimmed.split("\n").filter((l) => l.trim() && !l.startsWith("[")).length;
			const capped = record.result?.details?.resultLimitReached ? "+" : "";
			return theme.fg("dim", `${count}${capped} ${count === 1 ? "file" : "files"}`) + durSuffix;
		}
		case "ls": {
			const trimmed = rawText.trim();
			if (!trimmed || /^\(empty/i.test(trimmed)) {
				return theme.fg("dim", "empty") + durSuffix;
			}
			const count = trimmed.split("\n").filter((l) => l.trim() && !l.startsWith("[")).length;
			return theme.fg("dim", `${count} ${count === 1 ? "entry" : "entries"}`) + durSuffix;
		}
		default: {
			const trimmed = rawText.trim();
			if (!trimmed) return theme.fg("success", "✓") + durSuffix;
			const lines = trimmed.split("\n").filter((l) => l.trim()).length;
			if (lines <= 1 && trimmed.length <= 36) {
				return theme.fg("dim", singleLine(trimmed)) + durSuffix;
			}
			return theme.fg("dim", `${lines} lines`) + durSuffix;
		}
	}
}

function getSnippetLines(record: ToolRecord, theme: Theme, pad: string, width: number): string[] {
	const rawText = getResultText(record.result).trim();
	if (!rawText) return [];

	const isRunning = record.isPartial || record.result === undefined;
	const snippetIndent = `${pad}  `;

	// Show 1 live tail line while bash/shell is running
	if (isRunning && (record.toolName === "bash" || record.toolName === "powershell")) {
		const nonEmpty = rawText
			.split("\n")
			.map((l) => l.trim())
			.filter(Boolean);
		const lastLine = nonEmpty.at(-1);
		if (!lastLine) return [];
		const line = `${snippetIndent}${theme.fg("dim", "⎿ ")}${theme.fg("muted", singleLine(lastLine))}`;
		return [truncateToWidth(line, width)];
	}

	// Show up to 2 concise lines on error
	if (!isRunning && record.isError) {
		const nonEmpty = rawText
			.split("\n")
			.map((l) => l.trim())
			.filter(Boolean)
			.slice(0, 2);
		return nonEmpty.map((errLine, idx) => {
			const prefix = idx === 0 ? theme.fg("dim", "⎿ ") : "  ";
			const line = `${snippetIndent}${prefix}${theme.fg("error", singleLine(errLine))}`;
			return truncateToWidth(line, width);
		});
	}

	return [];
}

function renderSingleCompactRecord(record: ToolRecord, theme: Theme, width: number): string[] {
	const pad = " ".repeat(Math.max(0, record.outputPad));
	const isDone = !record.isPartial && record.result !== undefined;

	const icon = !isDone
		? record.executionStarted
			? theme.fg("warning", "◐")
			: theme.fg("dim", "◌")
		: record.isError
			? theme.fg("error", "✗")
			: theme.fg("success", "●");

	const label = theme.fg("toolTitle", theme.bold(friendlyToolName(record.toolName)));
	const targetInfo = formatToolTarget(record);
	const meta = formatToolMeta(record, theme);

	const prefix = `${pad}${icon} ${label}`;
	const metaChunk = meta ? `${theme.fg("dim", " · ")}${meta}` : "";

	let mainLine: string;
	if (!targetInfo.text) {
		mainLine = truncateToWidth(`${prefix}${metaChunk}`, width);
	} else {
		const prefixWidth = visibleWidth(prefix);
		const metaWidth = visibleWidth(metaChunk);
		const availableForTarget = width - prefixWidth - metaWidth - 1;
		if (availableForTarget >= 10) {
			const styledTarget = theme.fg(targetInfo.color, targetInfo.text);
			const fittedTarget = truncateToWidth(styledTarget, availableForTarget);
			mainLine = `${prefix} ${fittedTarget}${metaChunk}`;
		} else {
			mainLine = truncateToWidth(`${prefix} ${theme.fg(targetInfo.color, targetInfo.text)}${metaChunk}`, width);
		}
	}

	const lines = [truncateToWidth(mainLine, width)];
	const snippets = getSnippetLines(record, theme, pad, width);
	for (const s of snippets) lines.push(s);
	return lines;
}

function renderExplorationSummary(records: ToolRecord[], theme: Theme, width: number): string {
	const pad = " ".repeat(Math.max(0, records[0]?.outputPad ?? 1));
	const counts = {
		reads: 0,
		searches: 0,
		finds: 0,
		lists: 0,
		fetches: 0,
		other: 0,
	};
	let totalDuration = 0;

	for (const r of records) {
		if (r.durationMs) totalDuration += r.durationMs;
		switch (r.toolName) {
			case "read":
				counts.reads++;
				break;
			case "grep":
			case "web_search_exa":
			case "tool_search":
				counts.searches++;
				break;
			case "find":
				counts.finds++;
				break;
			case "ls":
				counts.lists++;
				break;
			case "web_fetch_exa":
				counts.fetches++;
				break;
			default:
				counts.other++;
				break;
		}
	}

	const parts: string[] = [];
	if (counts.reads > 0) parts.push(`${counts.reads} ${counts.reads === 1 ? "file" : "files"}`);
	if (counts.searches > 0) parts.push(`${counts.searches} ${counts.searches === 1 ? "search" : "searches"}`);
	if (counts.finds > 0) parts.push(`${counts.finds} ${counts.finds === 1 ? "find" : "finds"}`);
	if (counts.lists > 0) parts.push(`${counts.lists} ${counts.lists === 1 ? "listing" : "listings"}`);
	if (counts.fetches > 0) parts.push(`${counts.fetches} ${counts.fetches === 1 ? "page" : "pages"}`);
	if (counts.other > 0) parts.push(`${counts.other} ${counts.other === 1 ? "lookup" : "lookups"}`);

	const dur = totalDuration >= 300 ? theme.fg("dim", ` · ${formatDuration(totalDuration)}`) : "";
	const line =
		`${pad}${theme.fg("success", "●")} ` +
		`${theme.fg("toolTitle", theme.bold("Explored"))} ` +
		`${theme.fg("muted", parts.join(", "))}${dur}`;
	return truncateToWidth(line, width);
}

class CompactGroupComponent implements Component {
	private getLines: (width: number) => string[];
	private cachedWidth?: number;
	private cachedLines?: string[];

	constructor(getLines: (width: number) => string[]) {
		this.getLines = getLines;
	}

	setRenderer(getLines: (width: number) => string[]): void {
		this.getLines = getLines;
		this.invalidate();
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) {
			return this.cachedLines;
		}
		this.cachedWidth = width;
		this.cachedLines = this.getLines(width);
		return this.cachedLines;
	}
}

function createDefaultCallFallback(toolName: string, args: Record<string, any>, theme: Theme): Component {
	const argText = args && Object.keys(args).length > 0 ? ` ${JSON.stringify(args)}` : "";
	return new Text(`${theme.fg("toolTitle", theme.bold(toolName))}${theme.fg("dim", argText)}`, 0, 0);
}

function createDefaultResultFallback(
	result: ToolResultData,
	theme: Theme,
	expanded: boolean,
	context: ToolRenderContext,
): Component | undefined {
	const output = getResultText(result);
	if (!output) return undefined;
	const lines = output.split("\n");
	const shown = expanded ? lines : lines.slice(0, 10);
	const remaining = lines.length - shown.length;
	let text = shown.map((line) => theme.fg("toolOutput", line)).join("\n");
	if (remaining > 0) {
		text += `${theme.fg("muted", `\n... (${remaining} more lines,`)} ${context.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
	}
	return new Text(text, 0, 0);
}

function assistantMessageHasVisibleTextOrThinking(message: any): boolean {
	if (!message || !Array.isArray(message.content)) return false;
	for (const block of message.content) {
		if (block?.type === "text" && typeof block.text === "string" && block.text.trim().length > 0) {
			return true;
		}
		if (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim().length > 0) {
			return true;
		}
	}
	return false;
}

export default function piTraceExtension(pi: ExtensionAPI) {
	let mode: CompactMode = loadSavedMode();
	let currentCtx: ExtensionContext | undefined;

	// Mounted tool records and grouping state
	const records = new Map<string, ToolRecord>();
	const groups = new Map<string, ToolGroup>();
	const toolToGroupId = new Map<string, string>();
	const manuallyExpandedGroups = new Set<string>();

	// Live turn / working status state
	let liveActiveGroupId: string | undefined;
	let liveAssistant: { hasTextOrThinking: boolean; groupId?: string } | undefined;
	let agentRunning = false;
	let runStartedAt = 0;
	let runToolCount = 0;
	const activeRunningTools = new Map<string, { toolName: string; args: Record<string, any>; startedAt: number }>();
	let tickTimer: ReturnType<typeof setInterval> | undefined;

	function stopTickTimer(): void {
		if (tickTimer) {
			clearInterval(tickTimer);
			tickTimer = undefined;
		}
	}

	function applyHiddenThinkingLabel(ctx: ExtensionContext | undefined): void {
		if (!ctx || ctx.mode !== "tui") return;
		if (mode === "minimal") {
			ctx.ui.setHiddenThinkingLabel("");
		} else if (mode === "compact") {
			ctx.ui.setHiddenThinkingLabel("· thought");
		} else {
			ctx.ui.setHiddenThinkingLabel();
		}
	}

	function updateWorkingBorderMessage(ctx: ExtensionContext | undefined): void {
		if (!ctx || ctx.mode !== "tui") return;
		if (!agentRunning || mode === "off") {
			ctx.ui.setWorkingMessage();
			return;
		}

		const elapsed = formatLiveElapsed(Date.now() - runStartedAt);
		const elapsedSuffix = elapsed ? ` · ${elapsed}` : "";
		const running = [...activeRunningTools.values()];
		if (running.length === 1) {
			const r = running[0]!;
			const label = friendlyToolName(r.toolName).toLowerCase();
			const target = formatToolTarget({
				toolCallId: "",
				toolName: r.toolName,
				args: r.args,
				cwd: ctx.cwd,
				outputPad: 0,
				executionStarted: true,
				argsComplete: true,
				isPartial: true,
				isError: false,
				hasImage: false,
				expanded: false,
			}).text;
			const shortTarget = target.length > 36 ? `${target.slice(0, 33)}…` : target;
			const step = shortTarget ? `${label} ${shortTarget}` : label;
			const toolCountSuffix = runToolCount > 1 ? ` · ${runToolCount} tools` : "";
			ctx.ui.setWorkingMessage(`Running ${step}${elapsedSuffix}${toolCountSuffix}`);
			return;
		}

		if (running.length > 1) {
			const names = [...new Set(running.map((r) => friendlyToolName(r.toolName).toLowerCase()))].slice(0, 3).join(", ");
			ctx.ui.setWorkingMessage(`Running ${running.length} tools (${names})${elapsedSuffix}`);
			return;
		}

		if (runToolCount > 0) {
			ctx.ui.setWorkingMessage(`Working${elapsedSuffix} · ${runToolCount} ${runToolCount === 1 ? "tool" : "tools"}`);
		} else {
			ctx.ui.setWorkingMessage(elapsed ? `Working · ${elapsed}` : "Working…");
		}
	}

	function startTickTimer(ctx: ExtensionContext): void {
		stopTickTimer();
		if (ctx.mode !== "tui" || mode === "off") return;
		tickTimer = setInterval(() => {
			if (!agentRunning || !currentCtx) {
				stopTickTimer();
				return;
			}
			updateWorkingBorderMessage(currentCtx);
			// Refresh any running tool row leaders so elapsed times stay live
			const leadersToInvalidate = new Set<string>();
			for (const toolCallId of activeRunningTools.keys()) {
				const leaderId = getGroupLeaderId(toolCallId) ?? toolCallId;
				leadersToInvalidate.add(leaderId);
			}
			for (const id of leadersToInvalidate) {
				records.get(id)?.invalidate?.();
			}
		}, 1000);
		tickTimer.unref?.();
	}

	function addToolToGroup(groupId: string, toolCallId: string): ToolGroup {
		const existingGroupId = toolToGroupId.get(toolCallId);
		if (existingGroupId === groupId) {
			return groups.get(groupId)!;
		}
		if (existingGroupId) {
			const prev = groups.get(existingGroupId);
			if (prev) {
				prev.memberIds = prev.memberIds.filter((id) => id !== toolCallId);
				if (prev.memberIds.length === 0) groups.delete(existingGroupId);
			}
		}
		let group = groups.get(groupId);
		if (!group) {
			group = { id: groupId, memberIds: [] };
			groups.set(groupId, group);
		}
		if (!group.memberIds.includes(toolCallId)) {
			group.memberIds.push(toolCallId);
		}
		toolToGroupId.set(toolCallId, groupId);
		return group;
	}

	function getGroupLeaderId(toolCallId: string): string | undefined {
		const groupId = toolToGroupId.get(toolCallId);
		if (!groupId) return undefined;
		const group = groups.get(groupId);
		if (!group) return undefined;
		// Leader is the first member that is not forced standalone by an image
		for (const memberId of group.memberIds) {
			const rec = records.get(memberId);
			if (rec && !rec.hasImage) return memberId;
		}
		return group.memberIds[0];
	}

	function invalidateIds(ids: Iterable<string>): void {
		const unique = new Set(ids);
		queueMicrotask(() => {
			for (const id of unique) {
				records.get(id)?.invalidate?.();
			}
		});
	}

	function invalidateAllMounted(): void {
		invalidateIds(records.keys());
	}

	function rebuildGroupsFromSession(ctx: ExtensionContext): void {
		groups.clear();
		toolToGroupId.clear();
		manuallyExpandedGroups.clear();

		let entries: any[] = [];
		try {
			entries = ctx.sessionManager.buildContextEntries();
		} catch {
			return;
		}

		let activeGroupId: string | undefined;
		let groupCounter = 0;

		for (const entry of entries) {
			if (entry.type === "message") {
				const msg = entry.message;
				if (!msg) continue;
				if (msg.role === "assistant") {
					const hasVisible = assistantMessageHasVisibleTextOrThinking(msg);
					const toolCalls = Array.isArray(msg.content)
						? msg.content.filter((c: any) => c?.type === "toolCall" && typeof c.id === "string")
						: [];

					if (toolCalls.length === 0) {
						activeGroupId = undefined;
						continue;
					}

					if (hasVisible || !activeGroupId) {
						activeGroupId = `hist:${++groupCounter}`;
					}
					for (const tc of toolCalls) {
						addToolToGroup(activeGroupId, tc.id);
					}
				} else if (msg.role === "toolResult") {
					// Tool results belong to the preceding assistant tool calls; don't break the group
					continue;
				} else {
					activeGroupId = undefined;
				}
			} else if (entry.type === "custom" || entry.type === "compaction" || entry.type === "branch_summary" || entry.type === "custom_message") {
				activeGroupId = undefined;
			}
		}

		invalidateAllMounted();
	}

	function renderCompactGroupLines(leaderRecord: ToolRecord, theme: Theme, width: number): string[] {
		const groupId = toolToGroupId.get(leaderRecord.toolCallId);
		const group = groupId ? groups.get(groupId) : undefined;

		if (!group || group.memberIds.length <= 1) {
			return renderSingleCompactRecord(leaderRecord, theme, width);
		}

		const members: ToolRecord[] = [];
		for (const memberId of group.memberIds) {
			const rec = records.get(memberId);
			if (rec && !rec.hasImage) {
				members.push(rec);
			}
		}

		if (members.length <= 1) {
			return renderSingleCompactRecord(leaderRecord, theme, width);
		}

		if (mode === "minimal") {
			const lines: string[] = [];
			let i = 0;
			while (i < members.length) {
				const rec = members[i]!;
				const isCollapsibleExplore =
					!rec.isPartial &&
					rec.result !== undefined &&
					!rec.isError &&
					EXPLORATION_TOOLS.has(rec.toolName);

				if (isCollapsibleExplore) {
					const run: ToolRecord[] = [rec];
					let j = i + 1;
					while (j < members.length) {
						const nextRec = members[j]!;
						if (
							!nextRec.isPartial &&
							nextRec.result !== undefined &&
							!nextRec.isError &&
							EXPLORATION_TOOLS.has(nextRec.toolName)
						) {
							run.push(nextRec);
							j++;
						} else {
							break;
						}
					}
					if (run.length >= 2) {
						lines.push(renderExplorationSummary(run, theme, width));
					} else {
						lines.push(...renderSingleCompactRecord(rec, theme, width));
					}
					i = j;
				} else {
					lines.push(...renderSingleCompactRecord(rec, theme, width));
					i++;
				}
			}
			return lines;
		}

		// Standard compact mode: tightly stack every tool call in the group (0 blank lines between them)
		const lines: string[] = [];
		for (const rec of members) {
			lines.push(...renderSingleCompactRecord(rec, theme, width));
		}
		return lines;
	}

	function getOrCreateWrapperState(context: ToolRenderContext): WrapperState {
		if (!context.state.__compactWrapper) {
			context.state.__compactWrapper = {
				fallbackState: {},
			} satisfies WrapperState;
		}
		return context.state.__compactWrapper as WrapperState;
	}

	function upsertRecordFromContext(
		toolName: string,
		args: Record<string, any>,
		context: ToolRenderContext,
		result?: ToolResultData,
		isPartialOverride?: boolean,
	): ToolRecord {
		const existing = records.get(context.toolCallId);
		const isPartial = isPartialOverride ?? context.isPartial;
		const finalResult = result !== undefined ? result : existing?.result;
		const hasImage = result !== undefined ? hasResultImage(result) : (existing?.hasImage ?? false);

		const rec: ToolRecord = {
			toolCallId: context.toolCallId,
			toolName,
			args: args ?? {},
			cwd: context.cwd,
			outputPad: context.outputPad,
			executionStarted: context.executionStarted,
			argsComplete: context.argsComplete,
			isPartial,
			isError: context.isError,
			durationMs: context.durationMs ?? existing?.durationMs,
			startedAt: existing?.startedAt ?? activeRunningTools.get(context.toolCallId)?.startedAt ?? (context.executionStarted ? Date.now() : undefined),
			result: finalResult,
			hasImage,
			expanded: context.expanded,
			invalidate: context.invalidate,
		};
		records.set(context.toolCallId, rec);
		return rec;
	}

	function isGroupExpanded(groupId: string | undefined, contextExpanded: boolean): boolean {
		if (contextExpanded) return true;
		if (groupId && manuallyExpandedGroups.has(groupId)) return true;
		return false;
	}

	// =========================================================================
	// Universal Tool Renderer (built-in, MCP, and extension tools)
	// =========================================================================
	pi.registerToolRenderer((toolName, next): ToolRenderers => {
		const fallback = next();
		const fallbackIsSelfShell = fallback?.renderShell === "self";

		return {
			renderShell: "self",

			renderCall(args, theme, context) {
				const wrapper = getOrCreateWrapperState(context);
				const prevRecord = records.get(context.toolCallId);
				const prevExpanded = prevRecord?.expanded ?? false;
				const rec = upsertRecordFromContext(toolName, args, context);

				const groupId = toolToGroupId.get(context.toolCallId);
				const group = groupId ? groups.get(groupId) : undefined;
				const leaderId = group ? getGroupLeaderId(context.toolCallId) : undefined;
				const isLeader = !group || leaderId === context.toolCallId;

				// Sync click-to-expand on the group leader with its siblings
				if (group && isLeader && context.expanded !== prevExpanded) {
					if (context.expanded) {
						manuallyExpandedGroups.add(group.id);
					} else {
						manuallyExpandedGroups.delete(group.id);
					}
					const siblings = group.memberIds.filter((id) => id !== context.toolCallId);
					if (siblings.length > 0) invalidateIds(siblings);
				}

				const effectiveExpanded = isGroupExpanded(groupId, context.expanded);
				const renderNative = mode === "off" || effectiveExpanded;

				if (renderNative) {
					const fallbackCtx: ToolRenderContext = {
						...context,
						expanded: effectiveExpanded,
						state: wrapper.fallbackState,
						lastComponent: wrapper.fallbackCallComponent,
					};
					const callComp = fallback?.renderCall
						? fallback.renderCall(args, theme, fallbackCtx)
						: createDefaultCallFallback(toolName, args, theme);
					wrapper.fallbackCallComponent = callComp;

					if (fallbackIsSelfShell) {
						return callComp;
					}

					const bgFn = context.isPartial
						? (t: string) => theme.bg("toolPendingBg", t)
						: context.isError
							? (t: string) => theme.bg("toolErrorBg", t)
							: (t: string) => theme.bg("toolSuccessBg", t);

					if (!wrapper.nativeBox) {
						wrapper.nativeBox = new Box(context.outputPad, 1, bgFn);
					} else {
						wrapper.nativeBox.setPaddingX(context.outputPad);
						wrapper.nativeBox.setBgFn(bgFn);
						wrapper.nativeBox.clear();
					}
					wrapper.nativeBox.addChild(callComp);
					return wrapper.nativeBox;
				}

				// Compact / Minimal mode
				if (!isLeader && !rec.hasImage) {
					// Notify leader whenever this sibling updates
					if (leaderId && leaderId !== context.toolCallId) {
						invalidateIds([leaderId]);
					}
					return new Container();
				}

				const renderFn = (width: number) => {
					const latest = records.get(context.toolCallId) ?? rec;
					if (latest.hasImage) {
						return renderSingleCompactRecord(latest, theme, width);
					}
					return renderCompactGroupLines(latest, theme, width);
				};

				if (!wrapper.compactComponent) {
					wrapper.compactComponent = new CompactGroupComponent(renderFn);
				} else {
					wrapper.compactComponent.setRenderer(renderFn);
				}
				return wrapper.compactComponent;
			},

			renderResult(result, options: ToolRenderResultOptions, theme, context) {
				const wrapper = getOrCreateWrapperState(context);
				const prevHasImage = records.get(context.toolCallId)?.hasImage ?? false;
				const rec = upsertRecordFromContext(toolName, context.args, context, result as ToolResultData, options.isPartial);

				const groupId = toolToGroupId.get(context.toolCallId);
				const group = groupId ? groups.get(groupId) : undefined;
				const leaderId = group ? getGroupLeaderId(context.toolCallId) : undefined;
				const isLeader = !group || leaderId === context.toolCallId;

				// If an image appeared on a sibling, invalidate the leader so it stops including this member
				if (!prevHasImage && rec.hasImage && leaderId && leaderId !== context.toolCallId) {
					invalidateIds([leaderId]);
				}

				const effectiveExpanded = isGroupExpanded(groupId, options.expanded);
				const renderNative = mode === "off" || effectiveExpanded;

				if (renderNative) {
					const fallbackCtx: ToolRenderContext = {
						...context,
						expanded: effectiveExpanded,
						state: wrapper.fallbackState,
						lastComponent: wrapper.fallbackResultComponent,
					};
					const resultComp = fallback?.renderResult
						? fallback.renderResult(result, { ...options, expanded: effectiveExpanded }, theme, fallbackCtx)
						: createDefaultResultFallback(result as ToolResultData, theme, effectiveExpanded, context);
					wrapper.fallbackResultComponent = resultComp;

					if (fallbackIsSelfShell) {
						return resultComp ?? new Container();
					}

					const bgFn = options.isPartial
						? (t: string) => theme.bg("toolPendingBg", t)
						: context.isError
							? (t: string) => theme.bg("toolErrorBg", t)
							: (t: string) => theme.bg("toolSuccessBg", t);

					if (wrapper.nativeBox) {
						wrapper.nativeBox.setPaddingX(context.outputPad);
						wrapper.nativeBox.setBgFn(bgFn);
						if (resultComp) {
							wrapper.nativeBox.addChild(resultComp);
						}
					}
					return new Container();
				}

				// Compact / Minimal mode: renderCall's CompactGroupComponent renders both call + result on 1 line
				if (isLeader || rec.hasImage) {
					wrapper.compactComponent?.invalidate();
				} else if (leaderId && leaderId !== context.toolCallId) {
					invalidateIds([leaderId]);
				}
				return new Container();
			},
		};
	});

	// =========================================================================
	// Lifecycle Events
	// =========================================================================
	pi.on("session_start", (_event, ctx) => {
		currentCtx = ctx;
		applyHiddenThinkingLabel(ctx);
		rebuildGroupsFromSession(ctx);
	});

	pi.on("session_tree", (_event, ctx) => {
		currentCtx = ctx;
		records.clear();
		rebuildGroupsFromSession(ctx);
	});

	pi.on("session_compact", (_event, ctx) => {
		currentCtx = ctx;
		rebuildGroupsFromSession(ctx);
	});

	pi.on("session_shutdown", () => {
		stopTickTimer();
		agentRunning = false;
		activeRunningTools.clear();
		if (currentCtx?.mode === "tui") {
			currentCtx.ui.setWorkingMessage();
			currentCtx.ui.setHiddenThinkingLabel();
		}
		currentCtx = undefined;
	});

	pi.on("agent_start", (_event, ctx) => {
		currentCtx = ctx;
		agentRunning = true;
		runStartedAt = Date.now();
		runToolCount = 0;
		activeRunningTools.clear();
		liveActiveGroupId = undefined;
		liveAssistant = undefined;
		updateWorkingBorderMessage(ctx);
		startTickTimer(ctx);
	});

	pi.on("agent_settled", (_event, ctx) => {
		currentCtx = ctx;
		agentRunning = false;
		activeRunningTools.clear();
		liveActiveGroupId = undefined;
		liveAssistant = undefined;
		stopTickTimer();
		if (ctx.mode === "tui") {
			ctx.ui.setWorkingMessage();
		}
	});

	pi.on("message_start", (event) => {
		const msg = event.message as any;
		if (msg?.role === "assistant") {
			liveAssistant = { hasTextOrThinking: false };
		} else if (msg?.role !== "toolResult") {
			liveActiveGroupId = undefined;
			liveAssistant = undefined;
		}
	});

	const handleAssistantStreamMessage = (msg: any, isEnd: boolean) => {
		if (!msg || msg.role !== "assistant") return;
		if (!liveAssistant) {
			liveAssistant = { hasTextOrThinking: false };
		}
		if (assistantMessageHasVisibleTextOrThinking(msg)) {
			liveAssistant.hasTextOrThinking = true;
		}

		const toolCalls = Array.isArray(msg.content)
			? msg.content.filter((c: any) => c?.type === "toolCall" && typeof c.id === "string")
			: [];

		if (toolCalls.length > 0) {
			if (!liveAssistant.groupId) {
				if (!liveAssistant.hasTextOrThinking && liveActiveGroupId) {
					liveAssistant.groupId = liveActiveGroupId;
				} else {
					liveAssistant.groupId = `live:${toolCalls[0].id}`;
					liveActiveGroupId = liveAssistant.groupId;
				}
			}

			const leaderBefore = groups.get(liveAssistant.groupId)?.memberIds[0];
			let addedNew = false;
			for (const tc of toolCalls) {
				if (!toolToGroupId.has(tc.id)) {
					addToolToGroup(liveAssistant.groupId, tc.id);
					addedNew = true;
				}
			}
			if (addedNew && leaderBefore) {
				invalidateIds([leaderBefore]);
			}
		} else if (isEnd) {
			liveActiveGroupId = undefined;
		}

		if (isEnd) {
			liveAssistant = undefined;
		}
	};

	pi.on("message_update", (event) => {
		handleAssistantStreamMessage(event.message, false);
	});

	pi.on("message_end", (event) => {
		handleAssistantStreamMessage(event.message, true);
	});

	pi.on("tool_execution_start", (event, ctx) => {
		if (event.parentToolCallId) return;
		currentCtx = ctx;
		runToolCount++;
		const now = Date.now();
		activeRunningTools.set(event.toolCallId, {
			toolName: event.toolName,
			args: (event.args ?? {}) as Record<string, any>,
			startedAt: now,
		});
		const existing = records.get(event.toolCallId);
		if (existing && !existing.startedAt) {
			existing.startedAt = now;
		}
		updateWorkingBorderMessage(ctx);
	});

	pi.on("tool_execution_end", (event, ctx) => {
		if (event.parentToolCallId) return;
		currentCtx = ctx;
		activeRunningTools.delete(event.toolCallId);
		updateWorkingBorderMessage(ctx);
	});

	// =========================================================================
	// Command: /trace [compact|minimal|off]
	// =========================================================================
	pi.registerCommand("trace", {
		description: "Switch pi-trace trajectory rendering mode (compact, minimal, off)",
		getArgumentCompletions(prefix) {
			const options = [
				{ value: "compact", label: "compact", description: "1-line stacked tool calls, live border status" },
				{ value: "minimal", label: "minimal", description: "Also collapse consecutive reads/searches into 1 summary line" },
				{ value: "off", label: "off", description: "Restore default Pi tool boxes" },
			];
			const filtered = options.filter((o) => o.value.startsWith(prefix.trim().toLowerCase()));
			return filtered.length > 0 ? filtered : null;
		},
		async handler(args, ctx) {
			currentCtx = ctx;
			const arg = args.trim().toLowerCase();
			let nextMode: CompactMode | undefined;

			if (arg === "compact" || arg === "minimal" || arg === "off") {
				nextMode = arg;
			} else if (!arg && ctx.hasUI) {
				const labels: Record<CompactMode, string> = {
					compact: "compact — 1-line stacked tool calls (default)",
					minimal: "minimal — also group consecutive reads/searches",
					off: "off — restore default Pi tool boxes",
				};
				const choice = await ctx.ui.select(
					`pi-trace mode (current: ${mode})`,
					[labels.compact, labels.minimal, labels.off],
				);
				if (!choice) return;
				if (choice.startsWith("compact")) nextMode = "compact";
				else if (choice.startsWith("minimal")) nextMode = "minimal";
				else nextMode = "off";
			} else if (!arg) {
				nextMode = mode === "compact" ? "minimal" : mode === "minimal" ? "off" : "compact";
			} else {
				ctx.ui.notify(`Unknown mode "${arg}". Use: compact, minimal, or off`, "warning");
				return;
			}

			mode = nextMode;
			saveMode(mode);
			manuallyExpandedGroups.clear();
			applyHiddenThinkingLabel(ctx);
			updateWorkingBorderMessage(ctx);
			if (agentRunning && mode !== "off") {
				startTickTimer(ctx);
			} else if (mode === "off") {
				stopTickTimer();
			}
			invalidateAllMounted();
			ctx.ui.notify(`pi-trace: ${mode}`, "info");
		},
	});
}
