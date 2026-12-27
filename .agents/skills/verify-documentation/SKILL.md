---
name: verify-documentation
description: >
  Check Sampolio’s agent guides and reference docs when asked, or after a
  substantial feature, behavior, interface, data, integration, or workflow change.
  Run before commit or deployment. This skill edits documentation only.
---

# Verify Sampolio documentation

Use this after substantial implementation once its checks have run, or when the user requests a
review of documentation itself. Pure refactors, typos, and dependency updates without changed
behavior usually need no doc edits. Report that result only after checking the relevant scope.

## Pick the source of truth

- Root [`AGENTS.md`](../../../AGENTS.md) holds cross-cutting rules and the doc map. Edit it directly.
  `CLAUDE.md` imports it and `.github/copilot-instructions.md` links to it.
- The nearest `src/**/AGENTS.md` documents the local entry points, behavior, and test contracts.
  Discover the tracked set with `git ls-files 'src/**/AGENTS.md'` from the repository root.
- [`docs/README.md`](../../../docs/README.md) indexes long-form references. Use the existing
  [architecture](../../../docs/architecture.md),
  [projection and reconciliation](../../../docs/projections-and-reconciliation.md),
  [mortgage](../../../docs/mortgage.md), [features](../../../docs/features.md),
  [bank sync](../../../docs/bank-sync.md), [spending](../../../docs/spending.md), or
  [operations](../../../docs/operations.md) reference for the subsystem. Use
  [known gaps](../../../docs/known-gaps.md) for verified limitations and
  [improvements](../../../docs/improvements.md) for the backlog.

## Apply and verify

1. Identify the changed behaviors from the diff and the current request. Include renamed symbols,
   routes, settings, cache tags, data migrations, feature flags, commands, and user-facing conditions.
2. Read the closest guides and relevant implementation/tests. Check the real entry points and
   link targets. Remove stale statements and resolved known gaps. Keep dedicated docs authoritative
   for their details and link to them from the guides.
3. Use a new topical doc or nested guide only for a substantial, cohesive area. Update the index
   when adding, deleting, or renaming a doc. Ask about ambiguous placement only if the existing
   structure and the current request leave a meaningful choice. Preserve historical snapshots
   unless the user specifically asks to revise them.
4. Review the diff for current-state accuracy, local links, compatibility aliases, and duplication.
   Report the guides changed and what was checked, including any unresolved claims. The skill does
   not build, commit, deploy, or change code, tests, migrations, or config.
