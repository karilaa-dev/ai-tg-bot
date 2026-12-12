import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, it } from "vitest";

it("serves the website in Bun", async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ["test/web/http-smoke.ts"], { timeout: 30_000 });
  expect(stdout).toContain("Bun HTTP smoke passed");
}, 35_000);
