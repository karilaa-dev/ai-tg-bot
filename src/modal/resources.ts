// Modal bills at least the request while a VM is running. Keep the defaults
// and let all chats of one user share the extra capacity on demand.
export const MODAL_RESOURCES = {
  cpu: 0.125, cpuLimit: 4,
  memoryMiB: 128, memoryLimitMiB: 8192,
} as const;
