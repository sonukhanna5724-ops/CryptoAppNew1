# CryptoAppNew1 coding conventions

- Make code changes on a dedicated development branch based on `main`. Keep `main` protected and ask for explicit approval before merging or pushing to it.
- Use the [Delta Exchange data skill](.agents/skills/delta-exchange-data/SKILL.md) for public REST or WebSocket work. Keep the application read-only and credentials out of the repository.
- Start the web terminal and chart tools using [SETUP.md](SETUP.md). Keep preview and deployment separate. Production deployment requires an explicit user request and an authorized target.
- Store shared agent skills under `.agents/skills/`.
