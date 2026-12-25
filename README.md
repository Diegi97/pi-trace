# pi-trace

Compact, Claude Code / Codex-style trajectory rendering for the [Pi](https://pi.dev) TUI.

Replaces Pi's tall boxed multi-line tool previews with tightly stacked 1-line tool rows while preserving full native Pi output (diffs, syntax highlighting, truncation notices, inline images) on click or `Ctrl+O`.

## Preview

**`compact` mode (default):**

```text
 ● Read src/auth/session.ts:1-80 · 80 lines
 ● Read src/auth/token.ts · 42 lines
 ● Grep "verifyToken" in src/ · 3 matches
 ● Edit src/app.ts · +12 -4
 ✗ Bash npm test -- --run src/auth.test.ts · exit 1 · 840ms
   ⎿ FAIL src/auth.test.ts
     AssertionError: expected 200 to be 401
```

**`minimal` mode:**

```text
 ● Explored 2 files, 1 search
 ● Edit src/app.ts · +12 -4
 ✗ Bash npm test -- --run src/auth.test.ts · exit 1 · 840ms
   ⎿ FAIL src/auth.test.ts
     AssertionError: expected 200 to be 401
```

## Features

- **Universal tool support** — Uses `pi.registerToolRenderer` with `renderShell: "self"`, covering built-in tools (`read`, `edit`, `write`, `bash`, `powershell`, `grep`, `find`, `ls`), MCP tools, and custom extension tools without overriding tool execution.
- **Zero blank-line bloat** — Consecutive tool calls in a batch (and consecutive tool-only turns with no text/thinking between them) stack tightly with zero blank lines between rows.
- **Live progress in 0 extra lines** — Updates Pi's embedded editor-border working status (`Running bash npm test · 4s · 3 tools`) and shows a live 1-line `⎿` tail while shell commands run.
- **Actionable errors** — Shows 1–2 concise `⎿` error lines inline when a tool fails.
- **Native detail on demand** — Click any tool/group or press `Ctrl+O` to expand back to Pi's native boxed renderers. Inline images always remain visible.

## Install

```bash
pi install git:github.com/Diegi97/pi-trace
```

Or try it for a single session without installing:

```bash
pi -e git:github.com/Diegi97/pi-trace
```

## Usage

Run `/trace` to open the mode picker, or pass a mode directly:

| Command | Behavior |
|---|---|
| `/trace compact` | *(Default)* 1-line stacked tool calls + live border status |
| `/trace minimal` | Also collapses consecutive completed reads/searches/listings into 1 summary line and hides the hidden-thinking placeholder |
| `/trace off` | Restores Pi's default boxed tool rendering immediately |

Your chosen mode is saved to `~/.pi/agent/pi-trace.json`.

**Tip:** Pair with `Ctrl+T` (`hideThinkingBlock`) for an even tighter trajectory.
