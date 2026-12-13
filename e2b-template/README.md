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

## Office toolbox

The installed `office-python` environment includes python-docx, docxcompose, python-pptx, openpyxl, XlsxWriter and pypdf. The `office_uno` module loads Debian's matching LibreOffice Python bindings for advanced edits in a detached document. Use `docx` for Word locators, redlines and comments. Use `pptxgenjs-run` for new decks. The runnable [report](assets/office/example-report.py) and [presentation](assets/office/example-deck.cjs) examples exercise native text, tables, charts, notes and proportional image placement.

```sh
office-files inspect brief.docx --query "Revenue"
office-files inspect deck.pptx --slide 2
office-files inspect book.xlsx --sheet Sales --offset 0 --limit 20
office-files replace deck.pptx revised.pptx edits.json
office-files reorder revised.pptx final.pptx 2 1 3
office-files import older.doc editable.docx
office-files clean draft.docx report.docx
office-files export-pdf report.docx report.pdf
```

The replace command accepts an array of `{part, paragraph, find, replace}` objects from inspection. Each literal must match once within the specified Word or slide paragraph. Reordering needs one occurrence of each current slide number. Import opens legacy, OpenDocument and template inputs with macro execution and automatic link updates disabled. A format conversion may change advanced features. Retain the source and compare the rendered copy.

`office-files validate <file> <scratch-directory>` checks and renders a prepared copy. The report contains the draft hash in `input_sha256` and the delivery hash in `source_sha256`. The file `delivery.<extension>` exists when a rewrite was necessary. Only the host can grant visual approval. All slides including hidden ones are rendered for review. A regular PDF export respects hidden slides. Generated PDFs omit producer, creator and XMP metadata. Arbitrary uploaded PDFs are never rewritten by this command.

The installer runs `office-contract` against actual files and the installed renderer. It checks the generated packages, embedded metadata, selective edits, preserved content, imports, hidden slides, cropping, hyperlinks, formulas, corrupt archives and missing tools. To rerun these local checks in an already provisioned sandbox, execute `office-contract`. Keep the approved skill digests in `src/pi/officeSkills.ts` synchronized with changes to the corresponding guides.

## Python dependency locks

Refresh the locks for E2B Base's Python 3.11 with:

```sh
uv pip compile --upgrade --python-version 3.11 --generate-hashes --output-file e2b-template/assets/python/requirements.txt e2b-template/assets/python/requirements.in
uv pip compile --upgrade --python-version 3.11 --generate-hashes --output-file e2b-template/assets/office/requirements.txt e2b-template/assets/office/requirements.in
```

The [image recipe](template.ts) and [toolbox contract](assets/tool-contract.sh) list installed tools and executable checks. [Office dependencies](assets/office) use a separate environment.
