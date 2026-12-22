# Noesis Agent Skill

An agent skill (`noesis/SKILL.md`) for **Claude Code** and **Codex** that teaches assistants how to use the Noesis MCP server well: searching before acting, reading pages in layers to save tokens, avoiding duplicate pages, reusing existing tags, respecting approval levels and refusals, and keeping `<private>` content and secrets out of notes.

It requires the Noesis MCP server to be connected, either from **Settings → AI connections** in the desktop app or via the standalone [Node MCP sidecar](../../docs/mcp-node-sidecar.md).

## Install

Copy the `noesis` folder from `extensions/agent-skill/noesis` into your tool's user skills directory:

- **Claude Code:** `~/.claude/skills/noesis/` (Windows: `%USERPROFILE%\.claude\skills\noesis\`)
- **Codex:** `~/.codex/skills/noesis/` (Windows: `%USERPROFILE%\.codex\skills\noesis\`)

From the repository root:

```powershell
# PowerShell (Windows) — Claude Code
New-Item -ItemType Directory -Force "$env:USERPROFILE\.claude\skills" | Out-Null
Copy-Item -Recurse -Force .\extensions\agent-skill\noesis "$env:USERPROFILE\.claude\skills\"

# PowerShell (Windows) — Codex
New-Item -ItemType Directory -Force "$env:USERPROFILE\.codex\skills" | Out-Null
Copy-Item -Recurse -Force .\extensions\agent-skill\noesis "$env:USERPROFILE\.codex\skills\"
```

```bash
# macOS / Linux / Git Bash — Claude Code
mkdir -p ~/.claude/skills && cp -r extensions/agent-skill/noesis ~/.claude/skills/

# macOS / Linux / Git Bash — Codex
mkdir -p ~/.codex/skills && cp -r extensions/agent-skill/noesis ~/.codex/skills/
```

Start a new Claude Code or Codex session so it picks up the skill.

## Update

Pull the latest repository changes and copy `extensions/agent-skill/noesis` over the installed folder again (replacing the existing `SKILL.md`):

```bash
git pull
```

Then re-run the copy command above for Claude Code and/or Codex.
