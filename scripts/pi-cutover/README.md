# Pi to Codex cutover tools

These tools target the v2.4.1 SQLite installation with `/app/data/bot-modal-v231.db` and a separate `/app/data/files` Docker volume. They leave deployment, authentication and traffic control to the operator. The new worker runs the additive SQL migration on startup. No transcript importer or Pi credential conversion is needed for searchable history.

## Prepare locally

From the repository root with Bun 1.4.5 and installed dependencies, bundle the audit so it can run in either worker without installing packages there.

```sh
bun --no-env-file build scripts/pi-cutover/audit.ts --target=bun --outfile=dist/pi-audit.js
bun --no-env-file scripts/pi-cutover/env.ts --input /private/old.env
```

The preview shows removed names, changed nonsecret settings and credential presence. Use a private, flat Dokploy dotenv export. After building the [new Modal image](../../modal-template/README.md), add `--image "$NEW_IMAGE" --out /private/new.env` to write a new mode-0600 file. It contains the original secrets. Existing files are never overwritten. Keep the original for rollback. Compare the output with Dokploy before use. Keep DB, volume, deployment, Modal environment, web and Telegram settings unchanged. Retain OpenRouter for transcription and speech. Chat requires a fresh ChatGPT login or an official OpenAI API key.

## Check and back up on the Swarm host

Copy the audit bundle and `recovery.py` to a private directory. Use a local Docker daemon and Python 3.10+ with SQLite FTS5. Set `WORKER` to the single running container ID and `SERVICE` to its service name. Save the deployed configuration separately, including the trigger and source ref. The service snapshot below captures Swarm settings after scaling down.

```sh
docker exec -i "$WORKER" bun --no-env-file - before < pi-audit.js
OLD_IMAGE=$(docker inspect --format '{{.Image}}' "$WORKER")
```

Check the next scheduled time and the inventory. Investigate reported problems and changes in missing sources. Allow enough time for authorization. Stop intake, drain turns and stop the old worker completely. Keep automated deploys off. Use a new absolute path for `BACKUP` outside Docker storage.

```sh
python3 recovery.py capture "$BACKUP" --service "$SERVICE" --image "$OLD_IMAGE"
python3 recovery.py verify "$BACKUP"
docker run --rm -i --network none --entrypoint bun \
  --mount "type=bind,src=$BACKUP/rehearsal.db,dst=/backup.db,readonly" \
  "$OLD_IMAGE" --no-env-file - rehearse /backup.db < pi-audit.js
```

Capture requires zero replicas, no running volume consumers, the expected image and two local volumes. It saves the service JSON and image, copies both volume trees, checks local attachments and referenced Pi sessions, and makes a standalone SQLite backup from a copy with WAL recovery. Protect the whole directory as credentials and private user data. Keep a verified off-host copy. Back up the bound Modal Volumes separately. This host tool covers their database mappings only.

Rehearsal runs startup schema initialization twice on a disposable copy and compares counts and hashes for chats, search indexes, schedules, attachment records and Modal bindings. Both deployment and app default to `ai-tg-bot`. Pass matching environment variables to Docker if different. No bot, scheduler or provider is started. Any nonzero exit should stop the cutover.

## Switch and verify

Use stop-first order and one worker. Switch the worker and Modal image together. Sign in at `/admin?view=codex` immediately if needed. The scheduler and Telegram polling start automatically even if credentials are missing. Test an existing Pi chat, request an old detail using `search_thread`, open an old attachment, send a second message and check scheduled tasks. Set `WORKER` to the new container ID.

```sh
docker exec -i "$WORKER" bun --no-env-file - after < pi-audit.js
```

Compare with the before report. The audit checks credential shape, recorded native checkpoints and continued Pi threads. A successful live reply confirms provider access. Old transcripts and files remain available. Individual Pi messages lack native fork checkpoints, and Codex can retrieve older details on demand. Review scheduled prompts that assume implicit context.

## Recovery

Stop the new worker first. Preserve any new state and reconcile deliveries and schedules before restoring an older snapshot. An old snapshot can discard replies and repeat scheduled actions. Keep the current volumes intact.

```sh
python3 recovery.py stage "$BACKUP"
docker image load --input "$BACKUP/worker.tar"
```

Stage verifies the manifest and copies the original data and attachments into two fresh Docker volumes. Record the printed names immediately and keep them out of volume pruning. Neither command changes service mounts. Configure the old worker image, old environment including the old Modal image, and the staged mounts at the original paths. Verify Modal state separately and start one worker. Recheck the before report and message delivery.

## Local tests

```sh
bun --no-env-file run test test/pi-cutover.test.ts test/codex/appServer.test.ts test/application/schedules.test.ts
python3 -B scripts/pi-cutover/test_recovery.py
```
