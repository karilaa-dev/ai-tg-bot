# Moving a bot from E2B to Modal

This is an offline operation for an existing database with UUID thread and file IDs. For a new installation, follow the [setup instructions](../README.md#local-setup). The bot and maintenance commands never copy workspaces at startup. Keep one worker per database.

## What survives

| Data | Location after the switch |
| --- | --- |
| Telegram and web conversations, history, memory, settings and schedules | Existing SQLite or PostgreSQL database and Pi sessions on the bot host |
| Uploaded and generated attachments | Existing `FILE_STORAGE_PATH` plus registered recovery sources |
| Drafts, dotfiles, subdirectories and executable files | `/workspace/chats/<thread UUID>/workspace` on the user's Modal Volume v2 |
| Restored read-only inputs and immutable snapshots | Sibling `telegram-files` and `file-sources` directories |
| Running processes, packages installed in the old OS, RAM, home files outside the listed paths and scratch space | Excluded from the transfer |

The runner maps the active chat to `/home/user/workspace` and `/home/user/telegram-files`. An unprivileged command gets a private filesystem view, PID namespace and scratch directory. Applications that need a local server and a client should run both in one command. Simultaneous chats of the same user share a kernel, network and resource budget. Public website publishing is disabled.

The database binds a random volume name to a deployment and user, records the provider volume ID and gives each chat a stable workspace ID. Neither the image nor the VM ID identifies a file. A missing volume or mismatched workspace marker stops access. Chats without E2B mappings get a database reservation only. Their first workspace operation creates the directory and, if necessary, the volume and VM.

## Prepare and test the destination

1. Keep the bot on E2B. Install the pinned dependencies with `bun install --frozen-lockfile`. Keep the existing deployment ID. `SANDBOX_DEPLOYMENT_ID` accepts the same value as the legacy `E2B_DEPLOYMENT_ID`. Use a distinct ID and database for independent installations.
2. Set `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET` on the host. Use a consistent `MODAL_ENVIRONMENT` and `MODAL_APP_NAME` (default `ai-tg-bot`) for the build, test, migration and worker. Keep credentials out of the image and chat directories.
3. Run `bun run modal:build` in that environment. Save the returned `MODAL_IMAGE_ID` in the worker and migration configuration. A build creates a remote image and may incur charges.
4. Run `bun run modal:check --live` before moving real data. This paid check uses synthetic files, an in-memory database, a fresh volume, and temporary VMs. It exercises the archive helper, shared compute, concurrent chats, network access to example.com, the installed tools, attachment permissions, immutable copies and a remount. It prints elapsed times for first access, a warm command and a restart. On normal exit it removes the test resources. Check the provider dashboard after an interrupted test.

An optional offline rehearsal runs the same code against a local Docker image with networking disabled. Run it on a Linux host with Docker and a trusted checkout. The test uses `SYS_ADMIN` and a relaxed seccomp profile inside a temporary container for Bubblewrap. It mounts only a temporary Docker volume.

```sh
context=$(mktemp -d)
bun modal-template/build.ts --dockerfile > "$context/Dockerfile"
docker build -t ai-tg-modal-tools:test "$context"
bun run modal:check --docker ai-tg-modal-tools:test
```

The [VM runtime](https://modal.com/docs/guide/runtime-and-platform) supports nested Linux isolation. [Volume v2](https://modal.com/docs/guide/volumes) is required for explicit commits with `sync /workspace`. The worker uses [elastic CPU and memory limits](https://modal.com/docs/guide/sandbox-resources) and [public outbound access](https://modal.com/docs/guide/sandbox-networking). The bot does not configure tunnels. Test actual provider behaviour in the destination environment.

## Inventory and maintenance window

Set `DB_URL` explicitly to the original database. Run from the application directory with the existing `FILE_STORAGE_PATH` and Pi directory mounted. The default action reads the database only. It does not initialize the schema, contact providers, inspect file contents or print chat text.

```sh
bun run modal:migrate
```

- Check registered users, users with chats, users with VMs, messages, mapped and unmapped chats, source counts and unfinished turns. The fingerprint covers the source inventory. The separate progress counts track copied and verified workspaces and bytes.
- Resolve unexpected owners, deployments and orphan bindings first. The importer follows `thread_sandboxes` in this database. It never enumerates the account or assigns an unbound VM by its name or deployment label. Numeric legacy metadata must map to the same thread through `legacy_uuid_ids`.
- Review missing attachment sources independently. For any registered E2B source with a missing snapshot, the importer requires an exact size and SHA-256 match from the host file store. A record with no source at all remains unresolved. The preview cannot count unregistered drafts without opening the old VMs.
- Drain active turns and stop **every** bot, web, scheduled-job worker and file maintenance process writing to the database. Wait for the old sandboxes to pause. Take a consistent database backup, including the SQLite WAL if applicable, and copy the Pi directory, local attachments and original configuration. Confirm that the backup can be restored.
- Run the preview again while stopped. Keep the new fingerprint. Provide the normal application configuration plus the original `E2B_API_KEY` and destination credentials for the manual command. The CLI selects Modal internally. Keep the production worker stopped.

## Copy and verify

Run one importer. Replace the example variable with the fingerprint from the stopped deployment. The flags acknowledge the maintenance window. The tool checks unfinished turns and the inventory again but cannot prevent another operator from starting an old worker.

```sh
bun run modal:migrate --apply --offline --plan "$FINGERPRINT"
bun run modal:migrate
```

1. The importer validates each pending source ID, paused state, app, deployment, chat and Telegram owner before any resumes. It records durable reservations for all chats. It works through users sequentially, with at most one destination VM per user and one E2B source open at a time.
2. Each old sandbox produces a temporary root-only archive in `/tmp`. Allow enough free disk for the compressed workspace. The archive streams through the bot host to an isolated staging directory on the volume. Cleanup removes the temporary archive and pauses the source again. The importer never deletes an E2B sandbox.
3. The import preserves regular file contents and executable flags, hidden entries, empty directories and links inside the workspace. Permissions are normalized. Special files, unsafe links, bad ownership, unexpected existing data or checksum failures stop the import. Content checks include a path manifest and the digest and size of each immutable snapshot.
4. After a successful commit the database records a provisional checksum. A fresh VM must read the same data from the mounted volume. Only then are the user's workspaces and new Modal file sources marked ready in one transaction. Old mappings and sources remain in place.
5. If interrupted, keep the worker stopped and inspect the preview. Check for a running E2B sandbox and temporary archive after an abrupt process loss. Resolve the error and repeat the same command against the unchanged source. Committed copies are verified again, verified chats are skipped, and a differently populated destination is never overwritten. Investigate unexpected changes before using a new fingerprint.

### Links outside a workspace

The default migration stops when a workspace symlink points outside the chat. If you want to preserve the link information without exposing the target, run the offline command with explicit quarantine enabled.

```sh
bun run modal:migrate --apply --offline --plan "$FINGERPRINT" --quarantine-external-links
```

The exporter reads the link itself and stores its original path and target as text. It never follows the link or copies the target. The importer keeps these records in a root-only `.external-links.json` next to the chat's workspace on the volume, outside the agent's mounts. It checks the metadata checksum on a fresh mount and reports the number of quarantined links without disclosing paths. Internal workspace links are preserved. Links in attachment or snapshot directories, external symlink entries in a received archive and special files still fail verification. Programs that used external links, such as virtual environments that reference an old interpreter, may need to be recreated.

Receipts from 2.3.0 remain valid for unchanged workspaces. If the original worker has resumed serving requests, take a new offline backup and review all changes before continuing. A matching database fingerprint alone cannot prove that an E2B filesystem stayed unchanged. Use fresh copies for any sources that may have changed. Never replace newer application data with the interrupted database.

## Switch and roll back

When `progress.verified` equals `summary.mapped` and the importer finishes successfully, set `SANDBOX_PROVIDER=modal` on the worker. Leave the placement, image ID and deployment ID unchanged. Remove the E2B key from the running worker. Keep the old provider and backups available for recovery. Start one worker. Verify text-only replies, two old chats from one account, a previously cold chat, downloading an existing file, creating a new one, and reopening it after three minutes of inactivity.

To change tools later, build another Modal image, run the synthetic check and update the image ID after draining the worker. The first authorized use replaces an outdated VM and remounts the same user volume. No chat transfer is needed.

Before accepting new writes, rollback means stopping the worker and restoring the pre-migration database, Pi directory, attachments and configuration together. After any new Modal writes, preserve the new database and volumes and reconcile changes before rollback. Switching just the provider flag would expose stale files, so startup blocks that path. No automated reverse migration or provider cleanup is performed.
