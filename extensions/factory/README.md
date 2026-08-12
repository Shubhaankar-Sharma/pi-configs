# pi-factory

Overnight bug-fix line for GitHub issue trackers. Durable state lives in
SQLite (`~/.pi/agent/factory/factory.db`); events are the truth and identity
tables hold the latest known fields.

## Launch contract

The factory runs in ONE designated pi session, launched as `PI_FACTORY=1 pi`.
Only that process syncs on startup, runs the watcher timer, shows the footer,
and sends notifications. Every other pi process registers the factory tools
and commands (read-only use and `/factory sweep` work anywhere) but never
polls or notifies. Subagents inherit the env var but are headless, so the
watcher stays UI-gated anyway. The `/factory off` toggle layers under the
env gate: factory pi plus toggle on means the line runs.
