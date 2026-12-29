import { z } from "zod";
import { WebHttpError } from "./auth.js";

const id = z.string().regex(/^[a-f0-9]{64}$/);
const poll = z.strictObject({ id, start: z.boolean() });
// A 12-byte nonce, an 80-byte invitation and the GCM tag.
const approval = z.strictObject({ id, payload: z.string().regex(/^[A-Za-z0-9+/]{144}$/) });
const expired = () => new WebHttpError(409, "This connection request has expired. Start again from the app.");

// The client opens its browser with a random key in the fragment. Only the
// key's hash and an opaque, encrypted response travel through this relay.
// Neither the return address nor a command can be supplied by the browser.
export class DeviceCallbacks {
  private readonly pending = new Map<string, { expires: number; payload: string }>();

  private prune() {
    const now = Date.now();
    for (const [id, item] of this.pending) if (item.expires <= now) this.pending.delete(id);
  }

  receive(input: unknown) {
    const { id, start } = poll.parse(input);
    this.prune();
    if (start) {
      if (this.pending.has(id)) throw expired();
      if (this.pending.size >= 512) throw new WebHttpError(429, "Too many pending connection requests.");
      this.pending.set(id, { expires: Date.now() + 180_000, payload: "" });
    }
    const entry = this.pending.get(id);
    if (!entry) throw expired();
    // An interrupted poll may be retried. A K2 invitation itself is single-use.
    return { payload: entry.payload };
  }

  approve(input: unknown) {
    const { id, payload } = approval.parse(input);
    this.prune();
    const entry = this.pending.get(id);
    if (!entry || entry.payload) throw expired();
    entry.payload = payload;
  }

  clear() { this.pending.clear(); }
}
