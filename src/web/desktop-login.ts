import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { WebHttpError } from "./auth.js";
import { ChatRateLimit } from "./chat-auth.js";

const digest = (value: string) => createHash("sha256").update(value).digest();
const invalid = () => new WebHttpError(400, "Return to the app and sign in again.");
interface Grant {
  userId: number;
  browserHash: string;
  challenge: string;
  expires: number;
}

/** One-time authorization codes issued only after interactive consent on the
 * website. The client proves possession of its original PKCE verifier. */
export class DesktopLogins {
  private readonly grants = new Map<string, Grant>();
  private readonly approvals = new ChatRateLimit(10);
  private readonly exchanges = new ChatRateLimit(60);

  approve(challenge: string, userId: number, browserHash: string) {
    this.approvals.take(String(userId));
    const now = Date.now();
    for (const [key, entry] of this.grants) if (entry.expires <= now) this.grants.delete(key);
    if (this.grants.size >= 1024) throw new WebHttpError(503, "Sign-in is busy. Try again shortly.");
    const code = randomBytes(32).toString("base64url");
    this.grants.set(digest(code).toString("hex"), { userId, browserHash, challenge, expires: now + 60_000 });
    return { code };
  }

  consume(code: string, verifier: string, address: string) {
    this.exchanges.take(address);
    const key = digest(code).toString("hex");
    const entry = this.grants.get(key);
    if (!entry) throw invalid();
    // Consume before the first await, including failed exchanges.
    this.grants.delete(key);
    const actual = digest(verifier).toString("base64url");
    if (entry.expires <= Date.now() || actual.length !== entry.challenge.length
      || !timingSafeEqual(Buffer.from(actual), Buffer.from(entry.challenge))) throw invalid();
    return { userId: entry.userId, browserHash: entry.browserHash };
  }

  clear() { this.grants.clear(); this.approvals.clear(); this.exchanges.clear(); }
}
