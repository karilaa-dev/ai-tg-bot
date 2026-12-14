import { asRecord, numberField } from "../src/util/records.js";

// A final page alone can be untruncated. Count distinct lines across successful pages.
export function skillReadCoverage(path: string, results: ReadonlyArray<{ isError: boolean; details: unknown }>) {
  const lines = new Set<number>();
  let total: number | undefined;
  for (const result of results) {
    const page = asRecord(result.details);
    if (result.isError || page?.path !== path) continue;
    const start = numberField(page, "start_line");
    const end = numberField(page, "end_line");
    total = numberField(page, "total_lines");
    if (start === undefined || end === undefined) continue;
    for (let line = start; line <= end; line++) lines.add(line);
  }
  if (total === undefined) return "none";
  return lines.size === total ? "complete" : "partial";
}
