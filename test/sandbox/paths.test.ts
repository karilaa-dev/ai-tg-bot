import { describe, expect, it } from "vitest";
import {
  SANDBOX_TELEGRAM_FILES,
  SANDBOX_WORKSPACE,
  sandboxWorkingDirectory,
  sandboxWorkspaceFile,
} from "../../src/sandbox/paths.js";

describe("Modal paths", () => {
  it("maps logical paths into the writable thread workspace", () => {
    expect(sandboxWorkingDirectory("/")).toBe(SANDBOX_WORKSPACE);
    expect(sandboxWorkingDirectory("/reports/2026")).toBe(`${SANDBOX_WORKSPACE}/reports/2026`);
    expect(sandboxWorkspaceFile("/report.txt")).toBe(`${SANDBOX_WORKSPACE}/report.txt`);
  });

  it("allows the read-only Telegram directory as a command cwd but maps exports into the workspace", () => {
    expect(sandboxWorkingDirectory(SANDBOX_TELEGRAM_FILES)).toBe(SANDBOX_TELEGRAM_FILES);
    expect(sandboxWorkspaceFile(`${SANDBOX_TELEGRAM_FILES}/input.txt`))
      .toBe(`${SANDBOX_WORKSPACE}/home/user/telegram-files/input.txt`);
  });
});
