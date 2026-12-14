import { IconFingerprint } from "@tabler/icons-react";
import { useMemo } from "react";
import type { ChatPasskeys, ChatPasskeyPrompt } from "../chat-types.js";
import { ApiError, apiJson } from "./api.js";
import { AdminPage } from "./admin-page.js";
import { useAdminAccount } from "./auth.js";
import { ChatApiError } from "./chat/api.js";
import { PasskeyPrompt, usePasskeyOffer, type PasskeyOffer } from "./chat/passkey-prompt.js";
import { PasskeySettings } from "./chat/passkey-settings.js";
import type { PasskeyApi } from "./passkeys.js";

/**
 * The admin's own passkeys through the admin routes, so admins without a bot profile can enroll too.
 * Every call names `userId`; the server refuses it if another account has signed in since.
 */
function adminPasskeyApi(userId: number): PasskeyApi {
  const call = async <T,>(url: string, method = "GET", body?: unknown, signal?: AbortSignal): Promise<T> => {
    const headers: Record<string, string> = { "X-Admin-User": String(userId) };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    try { return await apiJson<T>(url, { method, headers, signal, body: body === undefined ? undefined : JSON.stringify(body) }); }
    // The shared passkey views read the server's explanation and status from chat errors.
    catch (error) { throw error instanceof ApiError ? new ChatApiError(error.message, error.status) : error; }
  };
  const item = (id: string) => `/api/admin/passkeys/${encodeURIComponent(id)}`;
  return {
    list: signal => call<ChatPasskeys>("/api/admin/passkeys", "GET", undefined, signal),
    options: () => call<Record<string, unknown>>("/api/admin/passkeys/options", "POST", {}),
    save: credential => call<ChatPasskeys>("/api/admin/passkeys", "POST", { credential }),
    rename: (id, name) => call<ChatPasskeys>(item(id), "PATCH", { name }),
    remove: id => call<ChatPasskeys>(item(id), "DELETE"),
    claimOffer: () => call<ChatPasskeyPrompt>("/api/admin/passkey-prompt", "POST"),
  };
}

export interface AdminPasskeys { available: boolean; api: PasskeyApi; offer: PasskeyOffer }

/** The admin's passkey API and the account's one-time offer, which the dashboard shows on every view. */
export function useAdminPasskeys(): AdminPasskeys {
  const { userId, passkeyAvailable } = useAdminAccount();
  const api = useMemo(() => adminPasskeyApi(userId), [userId]);
  const offer = usePasskeyOffer(userId, api, passkeyAvailable);
  return { available: passkeyAvailable, api, offer };
}

/** Keep the offer above the current page, like the chat workspace. */
export function AdminPasskeyOffer({ offer }: { offer: PasskeyOffer }) {
  if (offer.phase.kind === "hidden") return null;
  return <div className="chat-workspace-notice"><PasskeyPrompt offer={offer} /></div>;
}

export function AdminSignIn({ passkeys }: { passkeys: AdminPasskeys }) {
  const { userId } = useAdminAccount();
  return <AdminPage icon={IconFingerprint} title="Account settings" description={`Telegram ID ${userId}`}>
    {passkeys.available
      ? <PasskeySettings api={passkeys.api} onAdded={passkeys.offer.answered} revision={passkeys.offer.created} />
      : <p className="chat-muted">Passkeys are unavailable on this website.</p>}
  </AdminPage>;
}
