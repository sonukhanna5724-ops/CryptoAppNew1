@AGENTS.md

## Claude Code

- The shell hook in `.claude/hooks/guard-main.sh` protects `main` and asks for approval before pushing to it.
- Claude Code reads `.claude/skills/`. To use the shared skills locally, create the ignored link once.
  - Windows: `New-Item -ItemType Junction -Path .claude\skills -Target .agents\skills`
  - macOS/Linux: `ln -s ../.agents/skills .claude/skills`
