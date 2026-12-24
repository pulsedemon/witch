# Security

## Reporting a vulnerability

Keep suspected undisclosed vulnerabilities out of public issues and pull requests. Use [GitHub's private vulnerability reporting](https://github.com/pulsedemon/witch/security/advisories/new). Say what an attacker gains and how to reproduce it.

The [README's status](README.md#status) covers reports too: Witch is published as is, with no promise of a reply. Fixes land on `main`, the only maintained version.

## Scope

Witch runs the pinned versions of Claude Code, Codex and opencode by default. Check for [executable overrides](docs/rules.md#native-runtime-versions) before reporting a version. Report flaws in Witch’s configuration or integration with a runtime to Witch. Report flaws in the runtime itself to its maintainer.

The README's status says where Witch sends task context. The [rules](docs/rules.md) define the behavior a report is measured against, including how [opencode familiars stay read-only](docs/rules.md#witch-commands-and-compaction) and how [automatic review](docs/rules.md#automatic-review) handles permission requests.
