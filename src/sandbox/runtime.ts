import { checkManagedE2BTemplate } from "../e2b/templateNotFound.js";
import { ThreadE2BSandboxRuntimeManager } from "../e2b/threadRuntimeManager.js";
import { ModalRuntime } from "../modal/runtime.js";
import type { RuntimeInput } from "./files.js";
import type { CommandRuntime } from "./types.js";

export async function createCommandRuntime(input: RuntimeInput): Promise<CommandRuntime> {
  const { config, repos, logger } = input;
  await repos.modalWorkspaces.assertReady(config.SANDBOX_DEPLOYMENT_ID, config.SANDBOX_PROVIDER, config.MODAL_APP_NAME);
  if (config.SANDBOX_PROVIDER === "modal") return new ModalRuntime(input);
  if (logger) await checkManagedE2BTemplate(config, logger);
  return new ThreadE2BSandboxRuntimeManager(input);
}
