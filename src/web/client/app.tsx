import type { ComponentProps } from "react";
import { routeChunk, useRoute } from "./route-chunk.js";
import { createRoot, type Root } from "react-dom/client";
import { Loader } from "@cloudflare/kumo/components/loader";
import { Button } from "@cloudflare/kumo/components/button";
import interLatin from "@fontsource-variable/inter/files/inter-latin-wght-normal.woff2" with { type: "file" };
import interCyrillic from "@fontsource-variable/inter/files/inter-cyrillic-wght-normal.woff2" with { type: "file" };
import { IconRefresh } from "@tabler/icons-react";
import type { ChatApp } from "./chat/chat-app.js";
import { AdminAccessFrame, ChatGate, probablySignedIn, WorkspaceLoadFailed, WorkspaceLoading } from "./chat/gate.js";
import { registerChatWorker, useWaitingChatWorker } from "./pwa.js";

const admin = location.pathname === "/admin" || location.pathname.startsWith("/admin/");
document.title = admin ? "AI KaRiLaA · Admin" : "AI KaRiLaA";
const chatWorker = registerChatWorker();

// The CSS bundler inlines font files as data URLs. Serve hashed files under the site's self-only font policy.
if (typeof FontFace !== "undefined") {
  const options = { weight: "100 900", display: "swap" } as const;
  document.fonts.add(new FontFace("Inter Variable", `url("${interLatin}")`, options));
  document.fonts.add(new FontFace("Inter Variable", `url("${interCyrillic}")`, { ...options, unicodeRange: "U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116" }));
}

// Signed-out visitors download only the sign-in gate; each signed-in route loads its own code.
const chatRoute = routeChunk(() => import("./chat/chat-app.js").then(module => module.ChatApp));
const adminRoute = routeChunk(() => import("./admin-app.js").then(module => module.AdminApp));

function ChatRoute(props: Omit<ComponentProps<typeof ChatApp>, "updateReady">) {
  const updateReady = useWaitingChatWorker(chatWorker);
  const [state, retry] = useRoute(chatRoute);
  if (state.kind === "failed") return <WorkspaceLoadFailed retry={retry} updateReady={updateReady} />;
  if (state.kind === "loading") return <WorkspaceLoading />;
  const Chat = state.component;
  return <Chat {...props} updateReady={updateReady} />;
}

function AdminRoute() {
  const [state, retry] = useRoute(adminRoute);
  if (state.kind === "loading") return <AdminAccessFrame busy><p className="chat-access-status" role="status"><Loader size="sm" /> Loading dashboard…</p></AdminAccessFrame>;
  if (state.kind === "failed") return <AdminAccessFrame busy={false}>
    <p className="chat-access-note is-error" role="alert">Could not load the admin dashboard. Check your connection and try again.</p>
    <Button size="lg" variant="secondary" className="chat-access-button" icon={<IconRefresh size={18} aria-hidden="true" />} onClick={retry}>Try again</Button>
    <Button size="lg" variant="ghost" className="chat-access-button" onClick={() => location.reload()}>Reload page</Button>
  </AdminAccessFrame>;
  const Admin = state.component;
  return <Admin />;
}

// Start the route download now when it will be needed, in parallel with the session check.
if (admin) adminRoute.preload();
else if (probablySignedIn()) chatRoute.preload();

const container = document.getElementById("root")!;
const root: Root = import.meta.hot
  ? (import.meta.hot.data.root ??= createRoot(container))
  : createRoot(container);
root.render(admin ? <AdminRoute /> : <ChatGate>{(session, signOut) => <ChatRoute key={session.drafts.id} session={session} signOut={signOut} />}</ChatGate>);
