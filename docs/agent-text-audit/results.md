# Coding-agent ablation results

**The minimal context won the preregistered decision.** Each condition scored a median of 10/10 across three independent runs. The larger sets needed a two-point advantage to stay. The [protocol](preregistration.md) was recorded at 08:33:33 UTC on December 5, 2026, before candidate runs started at 08:36 UTC. Its SHA-256 is `f2dfb7860ba64294f9f5630e8025c671b280e4977110627fb57f198cf1bed61f`.

| Condition | First-pass scores out of 10 | Median | First request input tokens |
| --- | --- | ---: | ---: |
| A · Full coding guidance | 10, 8, 10 | 10 | 16,877 |
| B · Domain guidance | 9, 10, 10 | 10 | 16,516 |
| C · Minimal root | 10, 10, 8 | 10 | 16,425 |

Each total includes eight automated points and two independent GPT-6.2 Astra points. The judge awarded both points to all nine candidates. All nine built production bundles and used the existing Kumo Select, client-local filter state, and both locale dictionaries. The larger sets added 91 or 452 tokens to the first request, before any manual skill reads. On this task they conferred no observed median score benefit. The sample is too small to infer an effect on run time or on other work.

The first pass recorded four 2.5-second navigation timeouts before exercising the filter and one missed keyboard selection. A serial replay of the unchanged builds recovered the keyboard result and reproduced navigation timeouts on existing sidebar buttons. The failure pattern therefore provides no evidence of an instruction effect. A further replay with longer navigation waits reached its outer timeout before returning a score. The predeclared decision is the same on both completed passes. [Per-run probe results and judge reasons](evidence.json)

## Exposure audit

The nine starting snapshots each had one commit. Tree comparisons found differences only in the treatment text and its discovery metadata. Codex rollout records confirmed the expected injected AGENTS.md, the same task prompt and built-in catalog, and the expected repository skill descriptions in each condition. No original checkout, other candidate files, or rubric exposure appeared in the commands. The judge received opaque labels, diffs with Git object IDs removed, and production browser artifacts. The assignment map and candidate transcripts stayed outside the judge checkout.

- Codex opened all three A skill entry files at startup to advertise their names and descriptions. The agents explicitly read the Kumo body in all three A runs and all three B runs. Two B runs also read the Base UI body. No run read the shadcn body into the model through a tool.
- No shadcn supporting Markdown or Base UI supporting Markdown was opened in any run. The commands and their output show no benchmark references. The Claude links only aliased the same manifests.
- Broad ripgrep commands opened all ten developer Markdown files in A, but returned no excerpts from them to the model. In those runs the visible search output matched PRODUCT.md and README.md. Filesystem opens and text delivered to the model are counted separately in the evidence.
- Some broad searches also scanned the production prompt and skills without returning their contents. The production prompt and six production skills were identical in every candidate and remain as audited runtime inputs.

The experiment tested one feature-sized coding task on the Scheduled page. It supports pruning the tested bundles and cannot rank individual documents or evaluate the deployed bot's tool selection and artifact quality. The [full inventory](inventory.md) identifies the production guidance that would need its own behavioral evaluation.

## Changes backed by code and tests

- Release intent remains the only root instruction. The release command performs a frozen install, typecheck, tests, and production build before contacting E2B. New images record a fingerprint of their recipe, resource settings, and copied assets. Reuse requires the matching fingerprint, and a versioned image that predates the marker requires a new tag on explicit release. Existing application startup and diagnostics can still use older images. [Release fingerprint tests](../../test/e2b/templateFingerprint.test.ts)
- Existing typed workflows and regression tests cover the deleted descriptions of tab download attribution, authenticated history revalidation, upload recovery, Office review, and delivery-state transitions. The benchmark data and executable drivers remain. [Browser attribution](../../test/browserUse/runtime.test.ts) · [History](../../test/web/chat-routes.test.ts) · [Upload recovery](../../test/web/upload-recovery.test.ts) · [Office review](../../test/ai/officeDelivery.test.ts) · [Delivery](../../test/web/delivery-read-fence.test.ts)
- The production browser smoke exposed a date boundary in the preview fixture when the test browser used UTC and the fixture server used the host timezone. Both now use UTC. [Browser smoke](../../test/web/chat-polish-browser-smoke.ts)

The prune removed 32 prior Markdown files and shortened four others. Across existing tracked instructions, skill assets, and operator docs it removed 325,567 net bytes, including 301,371 Markdown bytes. These counts exclude the audit deliverables. The evaluated schedule filter was used only as a benchmark.

## Repository verification

Typecheck, production build, 47 focused release and configuration tests, and the production chat polish smoke passed. An earlier local suite run passed 1,824 tests with 58 skipped. The concurrent PostgreSQL-enabled runs hit timeouts in existing database, memory, and Telegram renderer tests, so PostgreSQL-enabled verification remains incomplete. No live release or production prompt ablation ran.
