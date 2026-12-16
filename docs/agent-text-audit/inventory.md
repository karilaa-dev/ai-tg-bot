# Agent-facing text inventory

Baseline aefa8c56e667fad0459b76c483b6cd0d2a4f3af6. Sizes are Git blob bytes from git ls-tree -rl. The baseline has 44 Markdown files totaling 382,674 bytes. There is one root AGENTS.md, no nested agent instruction files, no Cursor rule files, and three Claude symlinks to coding skills. The 21 coding-skill Markdown files total 212,773 bytes. The seven production prompt and skill inputs total 29,397 bytes.

**R** means the claim restates code, types, schemas, configuration, executable help, or existing tests. **E** means the applicable invariant can become executable enforcement. **J** means the judgment or rationale is a candidate for concise text. **H** identifies operator instructions, historical evidence, licensing, or other human documentation with an independent audience.

At the baseline commit, the bot rendered the production prompt from system_prompt.md, validated the six runtime skills by hash in `src/pi/officeSkills.ts`, and advertised them to its model. The coding-agent skills lived under .agents/skills. A coding-task score could not establish the effect of editing the production prompt or removing a runtime skill. Those changes required Pi evaluations using user-facing output, including built files for Office and CAD. For the current runtime, see [Codex App Server](../../modal-template/README.md#codex-app-server).

## Instructions, product, and architecture

| File | Bytes | Claim groups |
| --- | ---: | --- |
| AGENTS.md | 1,118 | **R** Bun lockfile omits app version. The E2B command builds or reuses, validates, and runs the live smoke. **E** compare against the published version, verify examples and lockfile consistency, detect changed image inputs and immutable tag collisions, and run the local release gates. **J** decide when to release and whether scope warrants a minor or major version. |
| PRODUCT.md | 3,475 | **R** platform, route split, authentication, settings/localization, scheduler, read markers, uploads, stack, brand assets, and preview path. **E** assert chat continuity and parity between entry points, search read isolation, and responsive/accessible behavior. **J** private audience and positioning, quiet chrome, honest progress, one conversation across frontends, established blue accent, familiar interaction and brand treatment, and avoiding invented marketing evidence. |
| docs/browser-download-identity.md | 2,957 | **R** file-count rule, time allowance, per-tab filtering, conservative ambiguity, refresh on send, stable indexes, expiry and session reset appear in browser runtime/tests. **E** exercise same-name downloads, unregistered events and late cross-tab downloads at the handler boundary. **J/H** provider events and cloud listing lack a join key, and attribution ambiguity is preferable to cross-thread delivery. |
| docs/state-machines.md | 16,626 | **R** owners and transitions for Telegram intake, web submission, durable queue/leases, coordinator, turn limits, draft, final delivery, activity and history/read fences. Conversation/account covers forks, titles, compaction, schedules, onboarding, access, login, credentials and process lifecycle. Files/tools covers ingestion, source restore, upload/recovery, store/downloads, outbound/Office, Pi/provider/image, sandbox, browser, database and memory. Web covers account gates, drafts/history/search, schedules/admin/preferences, attachment loads, usage/device login and the service worker. **E** state types, legal transitions and integration tests for cross-boundary cancel, duplicate, crash and late-result behavior. **J** ownership and recovery choices where the required product behavior leaves gaps. |
| docs/optmem.md | 9,873 | **R** bot/CLI dialect, config and storage, tenant visibility, transactions, tombstones, summary order, regex compatibility, cancellation and invariant fixtures. **E** retain exact output/bytes, snapshot stability, regex deadline and compatibility through probes. **J/H** upstream provenance, worker and host-library rationale, backup/recovery and operator invocation. |
| README.md | 66,291 | Mixed user help, installation, operations, architecture and evidence. See sections below. |
| e2b-template/README.md | 5,420 | **R** resource preset, installed packages, isolation, hash pins, version-derived tags, release and bundle contracts. **E** executable lock refresh and release checks, tag collision detection, and upgrade regression tests. **J/H** credential/setup examples, recovery, deployment identity and mapping preservation, upstream pin review and resource interpretation. |
| skills/README.md | 1,434 | **R** six advertised skills, hashes, read restriction, installed tools, delivery gate, and content-hash invalidation. **J/H** upstream review and license attribution. |
| test/fixtures/audio/README.md | 478 | **R** MIME/byte behavior is exercised in tests. **E** fixture generation can be an FFmpeg command covering codecs, rate, duration and AAC container. **H** source generation instructions establish speech-free fixture provenance. |

### Root README sections

| Section | Claim groups |
| --- | --- |
| Runtime model and agent harness | **R** model/provider selection and fallback, streaming stop, compact tables, audio retries/previews, input retries, reactions, tool status, turn/delivery budgets, ordered delivery, logging and cleanup. **E** executable limits and contracts replace duplicated constants. **H** user-visible outcomes and measured history. |
| Requirements, local setup, database, and Dokploy | **R** Bun pin, environment and database defaults, routing, credential precedence, priority mode and UUID migration. **E** lock and persistence/migration verification. **H/J** Telegram setup, secure credential choice, persistent paths, bookmark and orphan recovery, and deploying with Dokploy. |
| Scheduled chats | **R** persistence, once/recurring and downtime rules, same-conversation delivery, search and unread distinctions. **H** user controls. |
| E2B sandbox behavior, toolbox and settings | **R** isolation, storage, image/version, packages, pause/resume, upgrade, resource and network defaults. **E** immutability and contract verification. **H/J** operator credentials, overrides and stable deployment identity, use and setup of published sites. |
| Files, retrieval, Browser Use, and publication | **R** ingestion/cache/restore, immutable file sources, retention, browser/session/tab isolation, screen/download policy and publishing validation. **E** cross-tab and per-file boundaries, replay and recovery probes. **H/J** provider setup, recovery and publication examples, relevance and privacy for public output. |
| Prompt/provider and permanent memory | **R** snapshots, encrypted and fallback compaction, turn budgets, orphan grace, context pruning, provider routing, usage and memory behavior. **E** test transport/request contracts and settings. **H/J** memory controls, operator setup and migration. |
| Telegram commands, verification and benchmark | **R** commands duplicate registration/scripts. **E** standard checks in a shared executable entry point. **H** user discovery, live credentials and benchmark reproduction. |
| Conversation website and passkeys | **R** routes/headers, authentication and sessions, quotas, mirroring/read/OpenUI, frontend stack, PWA/cache, usage and previews, and passkey constraints. **E** auth and lifecycle integration, accessibility, build/chunk behavior and browser flows. **H/J** account use, API setup, proxy and deployment constraints, preview fixture commands and cost interpretation. |

## Historical engineering records

| File | Bytes | Claim groups |
| --- | ---: | --- |
| docs/harness-2.0.5.md | 6,446 | **R/E** prompt sizes, tool cycles, memory budget, failure accounting, delivery order and smoke checks. **H** supplied trace, cold/warm and provider results, cache measurements and limits. |
| docs/history-polling.md | 2,844 | **R/E** intervals, authenticated ETag, in-memory freshness, no-store, compaction and read behavior. **H** 160-message measurement and bandwidth/CPU result. |
| docs/office-review-2.0.7.md | 3,273 | **R/E** formula/relationship compatibility, external resources, labels, cleanup and upgrade locking. **H** PR findings, versioned validation and test counts. |
| docs/office-tools-2.0.6.md | 7,123 | **R/E** stack, package normalization, review/delivery and resource gates. **H** tools and Word provenance, measurements and Russian Tokyo request evidence. **J** visual quality and relevant imagery require artifact judgment. |
| docs/simplification-2.0.5.md | 6,537 | **R/E** ownership, code/delivery/prompts and database invariants. **H** earlier diff size, query comparison and validation. |
| docs/upload-cleanup.md | 2,667 | **R/E** revocation/fence rules, fsync and crash/parallel writer behavior. **H** benchmark fixture and filesystem effects. |
| docs/web-bundle.md | 3,942 | **R/E** entry-point split, hashed chunk caching and lazy loads. **J/H** tradeoffs, sign-in landmark and timing, and choice to keep rich rendering in the chat chunk. |

| Structured evidence | Bytes |
| --- | ---: |
| docs/benchmarks/harness-2.0.5.json | 76,137 |
| docs/benchmarks/history-polling.json | 5,014 |
| docs/benchmarks/office-review-2.0.7.json | 3,375 |
| docs/benchmarks/office-tools-2.0.6.json | 2,414 |
| docs/benchmarks/presentation-quality-2.0.6.json | 2,570 |
| docs/benchmarks/simplification-2.0.5.json | 42,816 |
| docs/benchmarks/upload-cleanup.json | 9,491 |
| docs/benchmarks/web-bundle.json | 9,119 |

## Coding-agent skills

The project uses Kumo, Tabler, Tailwind, React and Base UI. Shadcn-specific advice about scaffolding, registries, Radix migration and components is largely outside the existing app's stack. Enforce applicable local invariants through the types and behavior of the components this project uses.

| File | Bytes | Claim groups |
| --- | ---: | --- |
| .agents/skills/kumo-design/SKILL.md | 6,409 | **E** text size/tracking/weight, monospace size, color transitions, borders/shadows, radii, icon alignment, sticky separators, collapse sizing, LayerCard nesting and dialog mounting. **J** sentence case with proper nouns, grouping related copy, optical spacing and layout exceptions. |
| .agents/skills/shadcn/SKILL.md | 21,306 | **R** project configuration, APIs and CLI, duplicated rules/references for styling, composition, forms, icons, chat and setup. **E** check the in-repo accessibility and semantics. **J** choose components/library, preserve local changes, and interpret the requested design. |
| .agents/skills/shadcn/cli.md | 17,304 | **R** init/apply/add/search/view/docs/diff/info/build options, templates and presets repeat CLI help. **E** preview/update verification if the repo adopts the CLI. **J** choose a template and decide when to overwrite or migrate. |
| .agents/skills/shadcn/customization.md | 6,279 | **R** CSS variables, dark mode, radius, variants, preset and diff commands. **E** target maintained theme and variant states. **J** choose tokens, create wrappers or variants, and resolve upstream changes. |
| .agents/skills/shadcn/design-system-page.md | 15,790 | **R** examples repeat separate showcase assets. **E** component/state coverage, contrast, keyboard checks, and edge states for an actual showcase. **J** visual hierarchy, grouping, tiers, recipe choice and examples that communicate a real difference. |
| .agents/skills/shadcn/design-system.md | 21,621 | **R** scaffolding, component installation and coverage script. **E** exercise token mapping, variants, focus and dark state, and showcase coverage if adopted. **J** interpret the supplied design, select style, translate roles and judge fidelity. |
| .agents/skills/shadcn/mcp.md | 3,510 | **R** setup, tool list, inputs and registry settings repeat MCP and registry schemas. **E** validate actual configuration if adopted. **J** choose the registry and discovery path. |
| .agents/skills/shadcn/registry.md | 8,817 | **R** root/includes/items/dependencies/addresses and GitHub resolution repeat the registry schema and CLI. **E** validate a real registry in its build. **J** choose distribution scope and trusted registries. |
| .agents/skills/shadcn/rules/base-vs-radix.md | 6,954 | **R** render/asChild, native/non-native button, select/toggle/slider/accordion props and value types. **E** typecheck actual library and test labels/keyboard flow. **J** select a semantic equivalent during migration. |
| .agents/skills/shadcn/rules/chat.md | 8,018 | **R** scroller, message, bubble, attachment and marker APIs and stream/anchor hooks. **E** pinned/unpinned scrolling, streaming, jump and attachment focus/labels in app tests. **J** choose layout and when markers or scroll affordances help. |
| .agents/skills/shadcn/rules/composition.md | 4,892 | **R** Alert/Empty/Toast/Card/Avatar APIs and missing Button props. **E** accessible dialog titles, tabs/groups and menus in typed components/browser tests. **J** choose an overlay, callout vs empty state, and reuse vs new markup. |
| .agents/skills/shadcn/rules/forms.md | 4,857 | **R** FieldGroup/Field, InputGroup and addons, ToggleGroup and fieldset API. **E** labels, invalid/disabled behavior and grouping. **J** choose controls and group by user flow. |
| .agents/skills/shadcn/rules/icons.md | 1,958 | **R** component icon props and built-in icon sizing. **E** position/size and typed imports where relevant. **J** choose a meaningful icon and visible label when needed. |
| .agents/skills/shadcn/rules/styling.md | 4,675 | **R** variants, named utilities and cn examples. **E** explicit design tokens, raw status colors, dark/overlay overrides and finite class rules. **J** decide eligible exceptions, variant changes and useful motion. |
| .agents/skills/web-ui-base-ui/SKILL.md | 17,663 | **R** imports, part anatomy, state attributes, rendering utilities, forms and positioning. **E** typecheck props and test focus, placement, invalid state and cancellation. **J** select components and decide when to control state, compose or author a custom part. |
| .agents/skills/web-ui-base-ui/examples/composition.md | 9,846 | **R** render forms, useRender, merge refs and precedence. **E** forwarding, event ordering and prevention in shared implementations. **J** decide when polymorphism is warranted. |
| .agents/skills/web-ui-base-ui/examples/core.md | 9,470 | **R** menu/popover/portal/position API and keepMounted. **E** keyboard/focus, trigger/anchor, collision and mounting behavior. **J** choose the portal and anchor boundary. |
| .agents/skills/web-ui-base-ui/examples/forms.md | 9,259 | **R** Field/Fieldset/Form, validation modes and controlled form API. **E** labels, invalid/disabled state, error association and timing. **J** choose validation policy and grouping or an external runtime. |
| .agents/skills/web-ui-base-ui/examples/state.md | 7,905 | **R** default/controlled APIs, event details and cancellation, completion and actions. **E** state changes and animation races in normal use. **J** state ownership and when to veto a close. |
| .agents/skills/web-ui-base-ui/examples/styling.md | 8,423 | **R** attributes/callbacks/variables and transition lifecycle. **E** stable layout, hide/focus lifecycle and motion behavior. **J** choose a styling strategy and appropriate animation or mounting. |
| .agents/skills/web-ui-base-ui/reference.md | 17,817 | **R** imports, coverage, utilities, attributes, positioning, variables, event details, precedence and versions. **E** target installed library and product behavior in typecheck/interaction tests. **J** migration strategy and case-specific exceptions. |

| Coding skill collateral | Bytes | Role |
| --- | ---: | --- |
| .agents/skills/shadcn/agents/openai.yml | 238 | **R** skill discovery and icons metadata. |
| .agents/skills/shadcn/assets/shadcn-small.png | 1,049 | Discovery icon asset. |
| .agents/skills/shadcn/assets/shadcn.png | 3,852 | Discovery icon asset. |
| .agents/skills/shadcn/assets/showcase/color-pair.tsx | 3,470 | **E** showcase color sample. |
| .agents/skills/shadcn/assets/showcase/preview-states.css | 425 | **E** showcase state CSS. |
| .agents/skills/shadcn/assets/showcase/state-matrix.tsx | 1,682 | **E** showcase state rendering. |
| .agents/skills/shadcn/evals/evals.json | 10,626 | **E** upstream prompt/rubric fixtures for forms, dialogs, dashboards, chat, and design system scaffolds. |
| .agents/skills/shadcn/scripts/showcase-coverage.mjs | 1,453 | **E** executable upstream showcase coverage. |
| .agents/skills/web-ui-base-ui/metadata.yaml | 578 | **R** discovery metadata and provenance. |
| .claude/skills/kumo-design | 32 | Alias to .agents skills directory. |
| .claude/skills/shadcn | 27 | Alias to .agents skills directory. |
| .claude/skills/web-ui-base-ui | 35 | Alias to .agents skills directory. |
| skills-lock.json | 729 | Structured upstream source, skill paths and hashes. Update entries with installed package removals. |

## Production agent inputs

| File | Bytes | Claim groups |
| --- | ---: | --- |
| system_prompt.md | 4,401 | **R** model identity, workspace paths, tool division, file delivery/batch behavior, and metadata wire protocol appear in the renderer, schemas and runtime. **E** enforce workspace/publishing limits, image tool authorization where determinable, completion states, and task-relevant tool availability with runtime policies and tests. **J** language/style, infer action vs explanation and request permission where needed, which searches or sources satisfy a request, image synthesis intent, useful verification, selection among attachments and handling untrusted data. |
| skills/docx-cli/SKILL.md | 7,789 | **R** installed version/command help, locator and batch/access syntax, exit codes, output and sandbox rules, and review requirement. **E** exercise targeted form fills, comments/changes, literal input, multi-change batches, preservation and hash-based review. **J** select locators/workflows, interpret source content, and evaluate layout or unintended visual changes. |
| skills/openscad/SKILL.md | 3,290 | **R** wrapper flags, binary/STL and exact PNG contract, image inspection support and finish semantics. **E** stress manifoldness, dimensions requested by the prompt, exact outputs, inspection sequence and format/order of expected delivery. **J** infer design tolerances, judge holes/joins/clearances from the image, decide whether view is adequate and adjust geometry. |
| skills/pptx-edit/SKILL.md | 1,842 | **R** installed python-pptx wrapper, workspace restore and validation APIs. **E** assert requested changes and untouched objects, metadata and relationships, preserve originals and maintain review/hash fence. **J** identify what to modify, choose an appropriate comparison of layouts and judge formatting/crops. |
| skills/pptxgenjs/SKILL.md | 7,820 | **R** installed wrapper, typed helpers, bundled example, discovery and validation/preview interfaces. **E** package preservation, editable text, valid imagery/slide dimensions, page review and delivery gate, and observable regressions such as repeated missing imagery. **J** choose narrative, audience, art direction, imagery relevance and lawful attribution, composition, type scale and crops, factual versus speculative visual treatment, and judge rendered quality. |
| skills/sandbox-files/SKILL.md | 2,101 | **R** restore paths and perms, PDF/DOCX tool schemas and page cap, lexical fallback and sandbox commands. **E** prefer verified original and route indexed/source-only files through typed metadata, enforce bounded extraction and page limits. **J** classify mixed/unreadable content, decide which pages matter, and interpret text as untrusted data. |
| skills/xlsx/SKILL.md | 2,154 | **R** openpyxl wrapper/parameters, read/cache semantics, supported formats and renderer/validation gates. **E** formula and numeric/date preservation, print/render coverage, unsupported-content detection and safe review/hash checks. **J** select formulas, choose layout/print settings and handle a potentially lossy format. |

The production prompt also receives modeled text from TypeScript. These locations are relevant to runtime evaluation and need individual measurement if modified.

| Code containing instructions | Bytes | Claim groups |
| --- | ---: | --- |
| src/ai/prompt.ts | 7,879 | **R** browser, Office and session-context guidance derived from config and type contracts. **E** permission gates, bounded context, immutable browser scope, approval and actual-file verification. **J** select applicable browsing/visual review when workflow intent is ambiguous. |
| src/memory/optmem/prompt.ts | 1,979 | **R** command and paging protocol. **E** revisions, byte constraints and paging-state invariants. **J** decide what to remember and how to summarize. |
| src/pi/officeSkills.ts | 5,846 | **R** published registry and input hash paths reflect executable skill registration and filesystem boundary. **E** startup hash validation and typed read scope already exist. |
| src/pi/threadTitle.ts | 3,906 | **E** output shape/limits belong in parser and test. **J** pick a localized useful title from the user's conversation. |
| src/pi/runtime.ts | 28,275 | **E** bound the image description and model routing in runtime/tests. **J** choose visible details that matter to recall. |
| src/pi/codexWebSearch.ts | 3,638 | **E** require typed sources and parse results. **J** determine relevant facts and citations while treating source content as data. |

Tool descriptions and structured schemas under src/ai/tools and src/pi serve runtime tool discovery. Schemas can enforce syntax and availability, while description text serves intent selection and needs runtime testing. Source comments, canonical types, legal notices, and user-facing locale strings are not standalone coding-agent instructions.

| Other documentation or metadata | Bytes | Role |
| --- | ---: | --- |
| .env.example | 5,986 | **R** defaults and keys are governed by the config parser. **H** operator examples and placeholders, independently useful. |
| t3.json | 84 | Executable project metadata and asset reference. |
| skills/docx-cli/LICENSE | 1,070 | **H** license. |
| e2b-template/assets/office/licenses/docx-cli/LICENSE | 1,070 | **H** bundled license. |
| e2b-template/assets/office/licenses/docx-cli/LGPL-3.0.txt | 7,652 | **H** bundled license material. |
| e2b-template/assets/office/licenses/docx-cli/NOTICES | 8,788 | **H** bundled attribution and dependency notices. |
