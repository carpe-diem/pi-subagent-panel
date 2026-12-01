# Changelog

## 0.1.3 - 2026-12-01

- Published on npm as `@albertopaparelli/pi-subagent-panel`: `pi install npm:@albertopaparelli/pi-subagent-panel`.

## 0.1.2 - 2026-11-27

- A run announced twice is followed once.
- `exports` for `pi-subagent-panel/protocol`, `/child` and `/panel`, for launchers that start the
  sub-agent half from their own code.

## 0.1.1 - 2026-11-27

- `delegate` is read-only by default and says so with `readOnlyHint`; `PI_SUBAGENT_ALLOW_WRITES=1`
  lets it run agents that edit files or run commands.
- Screenshots in the README.

## 0.1.0 - 2026-11-27

- Side panel that follows sub-agents live: steps, results and text, tabs, full screen on narrow
  terminals.
- Talk to a sub-agent: steer it mid-run, stop it with Escape, continue its conversation after it
  finishes.
- `delegate` tool for plain pi, with agents from `~/.pi/agent/agents/*.md`.
- A file-and-event protocol so any launcher can drive the panel.
