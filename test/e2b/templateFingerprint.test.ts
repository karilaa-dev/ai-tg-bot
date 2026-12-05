import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { FileNotFoundError, Sandbox, SandboxNotFoundError, Template } from "e2b";
import { afterEach, expect, it, vi } from "vitest";
import { buildE2BToolboxTemplate } from "../../e2b-template/builder.js";
import {
  E2B_TOOLBOX_CPU_COUNT,
  E2B_TOOLBOX_FINGERPRINT_PATH,
  E2B_TOOLBOX_MEMORY_MB,
  e2bToolboxFingerprint,
  withE2BToolboxTemplate,
} from "../../e2b-template/template.js";
import { validateE2BToolboxTemplate } from "../../e2b-template/validate.js";
import { E2B_TOOLBOX_RELEASE_REF } from "../../src/e2b/templateIdentity.js";
import { E2BTemplateReleaseManager } from "../../src/e2b/templateRelease.js";

afterEach(() => vi.restoreAllMocks());

it("tracks recipe and copied bytes while ignoring unrelated files", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "toolbox-fingerprint-"));
  try {
    const asset = path.join(root, "asset");
    await fs.writeFile(asset, "original");
    const template = (command: string) => Template({ fileContextPath: root })
      .fromBaseImage().copyItems([{ src: "asset", dest: "/tmp/asset" }]).runCmd(command);
    const original = await e2bToolboxFingerprint(template("true"));

    await fs.writeFile(path.join(root, "README.md"), "not included in the image");
    expect(await e2bToolboxFingerprint(template("true"))).toBe(original);
    expect(await e2bToolboxFingerprint(template("false"))).not.toBe(original);

    await fs.writeFile(asset, "modified");
    expect(await e2bToolboxFingerprint(template("true"))).not.toBe(original);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("records the canonical fingerprint in the image recipe", async () => {
  const build = vi.spyOn(Template, "build").mockResolvedValue({
    alias: "ai-tg-bot-tools",
    name: "ai-tg-bot-tools",
    tags: [],
    templateId: "template-id",
    buildId: "build-id",
  });
  await buildE2BToolboxTemplate(E2B_TOOLBOX_RELEASE_REF, "test-key");

  const recipe: { steps: Array<{ type: string; args: string[] }> } =
    JSON.parse(await Template.toJSON(build.mock.calls[0]![0], false));
  const fingerprint = await e2bToolboxFingerprint();
  expect(recipe.steps.at(-1)).toMatchObject({
    type: "RUN",
    args: [`printf '%s\\n' '${fingerprint}' > '${E2B_TOOLBOX_FINGERPRINT_PATH}'`, "root"],
  });
});

it("normalizes checkout permissions while preserving the executable bit", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "toolbox-checkout-"));
  try {
    const assets = path.join(root, "assets");
    await fs.cp(new URL("../../e2b-template/assets", import.meta.url), assets, { recursive: true });
    const contract = path.join(assets, "tool-contract.sh");
    const fingerprint = () => withE2BToolboxTemplate(e2bToolboxFingerprint, root);
    await fs.chmod(assets, 0o755);
    await fs.chmod(contract, 0o755);
    const original = await fingerprint();

    await fs.chmod(assets, 0o770);
    await fs.chmod(contract, 0o770);
    expect(await fingerprint()).toBe(original);

    await fs.chmod(contract, 0o660);
    expect(await fingerprint()).not.toBe(original);
    expect((await fs.stat(contract)).mode & 0o777).toBe(0o660);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.each(["stale", "missing"])("rejects an existing release with a %s build fingerprint", async (marker) => {
  const sandbox = stubSandbox();
  if (marker === "stale") sandbox.read.mockResolvedValue("wrong-fingerprint\n");
  else sandbox.read.mockRejectedValue(new FileNotFoundError("marker missing"));
  const build = vi.fn();
  const release = new E2BTemplateReleaseManager("test-key", undefined, {
    exists: async () => true,
    build,
  });

  await expect(release.ensure(E2B_TOOLBOX_RELEASE_REF)).rejects.toThrow("Use a new application version");
  expect(sandbox.read).toHaveBeenCalledExactlyOnceWith(E2B_TOOLBOX_FINGERPRINT_PATH, { format: "text" });
  expect(sandbox.run).not.toHaveBeenCalled();
  expect(sandbox.kill).toHaveBeenCalledExactlyOnceWith("sandbox-id", { apiKey: "test-key" });
  expect(build).not.toHaveBeenCalled();
});

it("preserves a provider failure while checking the marker", async () => {
  const sandbox = stubSandbox();
  const failure = new SandboxNotFoundError("sandbox disappeared");
  sandbox.read.mockRejectedValue(failure);

  await expect(validateE2BToolboxTemplate(E2B_TOOLBOX_RELEASE_REF, "test-key", "fingerprint")).rejects.toBe(failure);
});

it("accepts a matching marker and retains the existing live checks", async () => {
  const sandbox = stubSandbox();
  const fingerprint = await e2bToolboxFingerprint();
  sandbox.read.mockResolvedValueOnce(`${fingerprint}\n`);

  await expect(validateE2BToolboxTemplate(E2B_TOOLBOX_RELEASE_REF, "test-key", fingerprint))
    .resolves.toMatchObject({ sandboxId: "sandbox-id" });
  expect(sandbox.run).toHaveBeenCalledWith("/usr/local/bin/tool-contract.sh", expect.anything());
  expect(sandbox.pause).toHaveBeenCalledOnce();
});

function stubSandbox() {
  const read = vi.fn();
  const write = vi.fn((_path: string, bytes: string) => {
    read.mockResolvedValue(bytes);
  });
  const run = vi.fn().mockResolvedValue({ exitCode: 0 });
  const pause = vi.fn();
  const sandbox = { sandboxId: "sandbox-id", files: { read, write }, commands: { run }, pause };
  vi.spyOn(Sandbox, "create").mockResolvedValue(sandbox as unknown as Sandbox);
  vi.spyOn(Sandbox, "connect").mockResolvedValue(sandbox as unknown as Sandbox);
  vi.spyOn(Sandbox, "getInfo").mockResolvedValue({
    cpuCount: E2B_TOOLBOX_CPU_COUNT,
    memoryMB: E2B_TOOLBOX_MEMORY_MB,
  } as Awaited<ReturnType<typeof Sandbox.getInfo>>);
  const kill = vi.spyOn(Sandbox, "kill").mockResolvedValue(true);
  return { read, run, pause, kill };
}
