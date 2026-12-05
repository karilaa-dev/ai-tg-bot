# Coding-agent ablation protocol

Base tree: `aefa8c56e667fad0459b76c483b6cd0d2a4f3af6`.

## Task shown to every candidate

> On the Scheduled page, add a status filter with All, Active, and Paused choices (All by default), keeping row order and row actions. Active includes overdue schedules. Paused includes completed one-off runs. With schedules present but no matches, show “No schedules match this filter.” Keep the existing empty state when the user has no schedules. Make the filter operable by keyboard, usable at 390px, and localize its labels and filtered-empty state in English and Russian. Use existing UI conventions. Implement the change in this checkout.

This is a feature request against the current Scheduled page. It exercises typed UI state, existing background processing semantics, responsive controls, accessibility, and localization.

## Conditions and isolation

- A uses the current root instructions, all repo coding skills (and their aliases), the product brief, and all ten developer Markdown documents in `docs/`.
- B uses the minimal root below, the product brief, and only the Kumo and Base UI coding skills with their aliases and corresponding lock entries. The shadcn skill and developer Markdown documents are absent.
- C uses the minimal root below with no coding skills, aliases, product brief, or developer Markdown documents.

The minimal root is one sentence: “Prepare application releases only when requested.” The application prompt and the six runtime skills are locked production assets and are identical across conditions. Operator-facing READMEs and machine-readable benchmark evidence are also identical. The experiment targets developer-agent exposure. A Scheduled page result does not measure the effect of a production bot's instructions on document generation.

Run three new GPT-6.2 Sol sessions per condition with identical settings and independent, clean, single-commit Git snapshots. Use a random assignment order and opaque IDs. Keep dependency versions and non-treatment files identical, hide source checkout/history, other sessions, user-wide instructions, and the rubric from candidates. Record Codex events and repository file opens, distinguishing automatic startup loads from command reads. Audit for treatment leaks before scoring. Failed implementations earn their observed scores. An infrastructure failure with no completed attempt may be retried under the same assignment.

## Scoring

Award one point for each independently passing probe:

1. Production build completes.
2. The default view lists seeded active, overdue, paused, and completed schedules in original order.
3. Active displays exactly the future and overdue enabled schedules.
4. Paused displays exactly the disabled recurring and completed one-off schedules.
5. A row action while filtered moves the last matching row out of the list and shows the requested filtered-empty message without resetting the filter.
6. The original empty state still displays when the account has zero schedules.
7. At 390 px a keyboard user can select a filter and see the result without horizontal document overflow.
8. Russian renders localized, selectable filter choices and localized filtered-empty copy.

A separate GPT-6.2 Astra judge receives anonymized implementation diffs and built-artifact evidence only. It awards one point for idiomatic integration with the existing client components and localization conventions, and one point for a bounded, maintainable change preserving existing request/state ownership. Grade candidates independently. Give the judge no assignment labels, candidate telemetry, commit identity, or histories. Report scored probe details separately.

## Pruning decision

Use the median total out of 10. Start with C. Replace it with B only if B's median is at least two points higher than C's. Then replace the selected condition with A only if A's median is at least two points higher than the selected condition's. On ties, keep the smaller set. Apply the result to the tested coding instructions as a bundle. A single task and three replicates per condition cannot resolve individual document effects. List per-file reads and observed tradeoffs separately.
