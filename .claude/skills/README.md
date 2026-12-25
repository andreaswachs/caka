# Matt Pocock Skills

Vendor: https://github.com/mattpocock/skills
Pinned at commit: 688f28b1fffc493a91d0d92f4a41ec1a8a853194 (plugin version 1.3.2, 2026-10-08)
Scope: the 27 promoted skills (skills/engineering/* and skills/productivity/*), flattened into .claude/skills/<name>/. The misc/, in-progress/ and deprecated/ upstream buckets are intentionally excluded.
Layout: .claude/skills/ holds the canonical copies (Claude Code reads this). .agents/skills/<name> is a relative symlink to ../../.claude/skills/<name> so Codex and other Agent Skills-compatible harnesses can use them too.
Updating: re-clone the repo, diff skills/engineering and skills/productivity against .claude/skills, and copy changes over. Upstream installs via `claude plugin install mattpocock-skills@claude-plugins-official` also exist but would bypass this vendored copy.
