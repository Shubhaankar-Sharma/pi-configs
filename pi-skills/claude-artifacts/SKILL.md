---
name: claude-artifacts
description: Create, publish, and iteratively update hosted HTML artifacts on claude.ai through the claude-artifacts MCP server. Use when the user asks to make an HTML artifact, visual plan, diagram-rich explainer, interactive page, or to modify an artifact created earlier.
compatibility: Requires claude-artifacts-mcp and an active Claude Code login from `claude /login`.
---

# Claude Artifacts

Use the `claude-artifacts` MCP tools to turn local HTML into a private-by-default `claude.ai/code/artifact/...` page and keep that page updated through follow-up requests.

## Create

1. Confirm the user explicitly asked for an artifact. Do not publish merely because HTML would be convenient.
2. Build one self-contained HTML file. Unless the user requests a project file, derive a session sidecar directory from `PI_SESSION_FILE`: remove the `.jsonl` suffix and create an `artifacts/` child, for example `${PI_SESSION_FILE%.jsonl}/artifacts/`. Use a stable descriptive filename there so follow-up edits can reuse it. If `PI_SESSION_FILE` is unavailable, use a private per-session directory under `~/.pi/agent/artifacts/` and report that fallback path.
3. Make the page useful as a visual artifact, not a prose dump:
   - Default to a polished dark theme unless the user explicitly requests otherwise. Set `color-scheme: dark`, use dark backgrounds throughout the page and diagrams, maintain accessible contrast, and avoid bright white panels or light-mode flashes.
   - Use clear hierarchy, deliberate typography, and responsive layout.
   - Prefer inline SVG, HTML, and CSS for architecture or flow diagrams.
   - Add lightweight inline JavaScript only when interaction helps.
   - Inline all CSS, scripts, fonts, and images. Published artifacts block external requests.
   - Include a meaningful `<title>` and keep the rendered page below 16 MiB.
4. Call the MCP `create` tool with the absolute file path plus a concise title, emoji favicon, and optional version label.
5. Return the stable artifact URL and retain the URL, artifact ID, version, and local source path in the conversation for follow-up edits.

Artifacts start private. Creating an artifact does not make it publicly shared.

## Follow-up edits

Treat requests such as “change the diagram,” “add another option,” or “update the artifact” as updates to the existing artifact, not new publications.

1. Reuse the prior local source file and artifact URL or ID.
2. Call `read` without content to obtain the current live version.
3. Edit the local HTML while preserving the existing design and requested stable URL.
4. Call `update` with the artifact URL or ID, the absolute file path, and the live version as `base_version` when that field is available. This prevents silently overwriting a concurrent update.
5. Return the same URL and the new version.

If the local source file is unavailable, call `read` with `content: true`, save the returned HTML to a temporary source file, then continue the update flow.

If an update reports a conflict, read the latest version and content, reconcile the requested changes, and retry. Never discard concurrent changes blindly.

## Tool access

Prefer the directly registered `claude-artifacts` MCP tools. If they are not registered directly, use the `mcp` proxy to find and invoke the server’s `create`, `read`, `update`, `list`, and `delete` tools. Follow the live tool schema. MCP adapters may normalize names to forms such as `claude_artifacts__create`.

Use `list` when the user refers to an earlier artifact but has not supplied its URL. Use `delete` only when the user explicitly asks to delete an artifact.

## Failure handling

- Missing or expired login: ask the user to run `claude /login`, then retry.
- Missing tool/server: report that the `claude-artifacts` MCP server is not connected. Do not substitute another hosting service without asking.
- Publishing or update failure: preserve the local HTML and report its path alongside the error.
- Never print, copy, or persist Claude OAuth credentials.
