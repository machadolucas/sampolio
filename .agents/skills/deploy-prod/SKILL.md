---
name: deploy-prod
description: >
  Deploy Sampolio to the live launchd service only on an explicit production-deploy
  request. Verify the source, make an encrypted backup, run guarded gates, activate
  the build, and confirm local and Caddy health. The deploy request authorizes the
  restart after the gates pass.
---

# Deploy Sampolio to production

Read [the operations runbook](../../../docs/operations.md#6-operations-runbook) and the operator's private
deployment notes first. Locate the host's resource guard and set `HEAVY_JOB` to its
absolute path. Stop if the guard or the expected deployment configuration is missing. Work in the deployed checkout at `$HOME/sampolio`.
`scripts/prod-service.sh domain` detects the loaded `com.sampolio.app` domain. In system mode the
LaunchDaemon reads its private `~/.sampolio/launchd.env` through `launchd-run.sh`. The GUI
LaunchAgent reads its previously loaded plist. Use the established Node 26 and pinned pnpm.

## 1. Identify the release and record the backup

Review `git status --short`, `git branch --show-current`, and `git log -1 --oneline` in the deployed
checkout. Report the exact source and any local changes included in the requested deployment. If
there are out-of-scope edits that make the requested source ambiguous, resolve that before shipping.
This skill deploys the authorized checkout and does not commit or push.

Run `./scripts/prod-service.sh snapshot` there. It obtains the key and data directory from the
production environment or GUI plist. Verify that the encrypted snapshot was written with the
expected configured key source and never print the key. Use the backup recipe in the operations
runbook for the timestamped, private archive. Include `data/snapshots/sampolio.db`, exclude the live
DB and WAL companions, and exclude secret dotfiles. With the default data directory:

```sh
umask 077
sampolio_archive="$HOME/sampolio-data-backup-$(date +%Y%m%d-%H%M%S).tar.gz"
tar -czf "$sampolio_archive" -C "$HOME/.sampolio" \
  --exclude='data/.encryption_key' --exclude='data/.auth_secret' --exclude='data/.auth_url' \
  --exclude='data/sampolio.db' --exclude='data/sampolio.db-wal' --exclude='data/sampolio.db-shm' data
tar -tzf "$sampolio_archive" >/dev/null
```

Verify that the snapshot belongs to this run. Check the archive for the snapshot
and for accidentally included secret files before proceeding. Record its path and size
privately. A missing database can make the snapshot command a no-op.

## 2. Run the gates

Update `CACHE_VERSION` in `public/sw.js` if the deployed revision changes the service worker or a
stably named cached asset. Compare with the deployed revision even if the working tree is clean.

Run from the selected build checkout with the established Node and pnpm on `PATH`:

```sh
export HEAVY_MIN_DISK_GB=40 HEAVY_ABORT_DISK_GB=40
test -x "$HEAVY_JOB" || exit 1
"$HEAVY_JOB" bash -c 'pnpm install --frozen-lockfile && pnpm lint && pnpm test --maxWorkers=2 && NEXT_DIST_DIR=.next-prod pnpm build'
```

Keep the strict release-age policy. A lockfile mismatch or embargo is a failed gate. Exit 75
means stop and report. Any install, lint, test, or build failure stops activation. Use disposable
build configuration and data when staging outside the live checkout. The production artifact name
is `.next-prod`; verify its `BUILD_ID`. Use the synthetic browser harness for browser verification.
`pnpm test:e2e:production` already applies the resource guard and needs its own isolated worktree.

## 3. Activate the verified runtime

- **Code-only, existing dependencies:** run `./scripts/prod-service.sh restart` from the deployed
  checkout after the gates pass. An in-place build modifies served files on disk while the old
  process runs. Avoid a dependency change through this path.
- **Staged system-daemon promotion:** build and test in an isolated checkout with the intended
  source and frozen dependency tree. Preserve the previous runtime pair. Run
  `./scripts/prod-service.sh hold` in the deployed checkout, promote the matching `node_modules`
  and `.next-prod` together, then run `./scripts/prod-service.sh release`. If either swap fails,
  restore the captured matching pair before release. Both hold commands require the loaded system
  domain. Follow the runbook for recovery or GUI reloads.

The restart command waits for a new PID and HTTP 307/200 on loopback. A passing gate set and an
explicit deploy request authorize activation without another prompt. Do not reinstall the launchd
job for a routine deploy. Do not modify the live data directory except for the verified snapshots.

## 4. Verify and report

Run `./scripts/prod-service.sh status` and check `lsof -nP -iTCP:3999 -sTCP:LISTEN` for loopback only.
Expect HTTP 307 or 200 at `http://127.0.0.1:3999/`, a 200 at `/auth/signin`, and the corresponding
responses through the configured HTTPS host. Read only the relevant fresh startup errors and check
that the database opened with the expected runtime. Refresh the verified snapshot after deployment.
Report the source, checks, HTTP results, and backup path. If recovery is needed, preserve the current
live DB. Report the available artifact rollback and wait for the operator’s rollback decision after a failed
activation. Restoring a data snapshot discards later writes
and needs separate authorization. Report any required system-level launchd recovery to the operator.
