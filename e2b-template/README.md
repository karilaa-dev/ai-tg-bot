# E2B toolbox template

The bot uses the private `ai-tg-bot-tools:v<app version>` image. Its release tag follows `package.json`. Put `E2B_API_KEY` and the normal application secrets in the ignored root `.env`.

When preparing a new application release, compare `package.json` with the latest published release and advance the version if needed. Run one toolbox release at a time per version tag. A toolbox retry uses the same application version.

```sh
bun run e2b:release
```

The command runs local verification before building or reusing the image, then prints the `E2B_TEMPLATE` value after live validation. Reuse requires a matching build fingerprint. Use a new application version when an existing tag has different inputs or predates the fingerprint check.

## Diagnostics and recovery

```sh
bun run e2b:template:build
E2B_TEMPLATE=ai-tg-bot-tools:<tag> bun run e2b:template:check
E2B_TEMPLATE=ai-tg-bot-tools:<tag> bun run live:e2b-check
E2B_PROMOTE_TAG=<tag> bun run e2b:template:promote
```

The last command changes the legacy production alias. An explicit `E2B_TEMPLATE` override selects the image for newly created sandboxes. Keep `E2B_DEPLOYMENT_ID` and the database's `thread_sandboxes` mappings during upgrades so existing threads reconnect to their original workspaces.

Use `bun run live:pi-image-check` for the full image generation and deck delivery workflow. Run `E2B_UPGRADE_FROM=ai-tg-bot-tools:v2.0.6 bun run live:e2b-check` to check in-place updates against an earlier image. Both checks use disposable sessions.

## Python dependency locks

Refresh the locks for E2B Base's Python 3.11 with:

```sh
uv pip compile --upgrade --python-version 3.11 --generate-hashes --output-file e2b-template/assets/python/requirements.txt e2b-template/assets/python/requirements.in
uv pip compile --upgrade --python-version 3.11 --generate-hashes --output-file e2b-template/assets/office/requirements.txt e2b-template/assets/office/requirements.in
```

The [image recipe](template.ts) and [toolbox contract](assets/tool-contract.sh) list installed tools and executable checks. [Office dependencies](assets/office) use a separate environment.
