# Modal toolbox image

From the project root, install dependencies with `bun install --frozen-lockfile`. Set `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET` on the host. Keep `MODAL_ENVIRONMENT` and `MODAL_APP_NAME` consistent with the worker. The build includes only the assets listed in [image.ts](image.ts) and the [workspace runner](workspace.py).

```sh
bun run modal:build
# Set MODAL_IMAGE_ID to the printed ID before running the check.
bun run modal:check --live
```

Both commands use paid Modal resources. The check uses synthetic data, an in-memory database, a fresh volume and temporary VMs. It checks chat isolation, VM reuse, attachment permissions, snapshots, file persistence after a restart, outbound networking and the installed tools. It removes test resources on normal exit. Check the Modal dashboard if the process is interrupted.

To update the toolbox, drain active turns and restart the worker with the new image ID. Keep the deployment ID and volume bindings unchanged. The next workspace operation replaces an outdated VM and remounts the user's volume.

## Local check

The Docker check runs without network access on a Linux host. It needs a trusted image because Bubblewrap requires `SYS_ADMIN` and a relaxed seccomp profile in the temporary container. Use an empty build context to keep local files and credentials out of the build.

```sh
context=$(mktemp -d)
bun modal-template/build.ts --dockerfile > "$context/Dockerfile"
docker build -t ai-tg-modal-tools:test "$context"
bun run modal:check --docker ai-tg-modal-tools:test
```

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

Run these commands from the repository root to refresh both Python 3.11 environments.

```sh
uv pip compile --upgrade --python-version 3.11 --generate-hashes --output-file modal-template/assets/python/requirements.txt modal-template/assets/python/requirements.in
uv pip compile --upgrade --python-version 3.11 --generate-hashes --output-file modal-template/assets/office/requirements.txt modal-template/assets/office/requirements.in
```

The [toolbox recipe](toolbox.ts) and [toolbox contract](assets/tool-contract.sh) list installed tools and executable checks. [Office dependencies](assets/office) use a separate environment.
