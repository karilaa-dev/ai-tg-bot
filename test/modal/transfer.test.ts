import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

// Run the exact helper uploaded to the VMs on throwaway temporary files. The
// unprivileged fixture only stubs ownership changes. The Docker check runs as
// the actual image users and verifies the resulting mount permissions.
it("round-trips real archives, refuses unsafe entries and never overwrites new work", () => {
  const result = execFileSync("python3", ["-IB", "test/modal/transfer_contract.py"], { encoding: "utf8", timeout: 10_000 });
  expect(result.trim()).toBe("ok");
});
