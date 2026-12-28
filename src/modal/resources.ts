// Modal bills at least the request while a VM is running, independently of its limits.
export const MODAL_REQUESTS = { cpu: 0.125, memoryMiB: 128 } as const;
export const MODAL_DEFAULT_LIMITS = { MODAL_CPU_LIMIT: 8, MODAL_MEMORY_LIMIT_MIB: 16_384 } as const;
