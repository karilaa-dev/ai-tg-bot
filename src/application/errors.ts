export class SandboxStartupError extends Error {}

export class MissingCodexContext extends Error {}

export class ConversationError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
