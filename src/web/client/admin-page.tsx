import type { ReactNode } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { IconArrowLeft, IconRefresh } from "@tabler/icons-react";
import { MobileNavButton, PageHeader, PageTitle } from "./chat/shell-parts.js";

export function AdminNavigation({ back, backLabel = "Back to conversations" }: { back?: () => void; backLabel?: string }) {
  return <>
    <MobileNavButton label="Open navigation" />
    {back && <Button variant="ghost" shape="square" aria-label={backLabel} title={backLabel} onClick={back}><IconArrowLeft size={18} aria-hidden="true" /></Button>}
  </>;
}

/** Admin settings use the chat's page column, with refresh and parent navigation in the toolbar. */
export function AdminPage({ title, description, back, backLabel, refresh, busy, children }: {
  title: string;
  description?: string;
  back?: () => void;
  backLabel?: string;
  refresh?: () => void;
  busy?: boolean;
  children: ReactNode;
}) {
  return <div className="chat-view">
    <PageHeader leading={<AdminNavigation back={back} backLabel={backLabel} />} actions={refresh &&
      <Button variant="ghost" disabled={busy} onClick={refresh} icon={<IconRefresh size={16} aria-hidden="true" />}>Refresh</Button>} />
    <div className="chat-page-scroll"><div className="chat-page admin-page" aria-busy={busy}>
      <PageTitle title={title} description={description} />
      {children}
    </div></div>
  </div>;
}
