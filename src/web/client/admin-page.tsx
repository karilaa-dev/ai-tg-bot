import type { ReactNode } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Tooltip } from "@cloudflare/kumo/components/tooltip";
import { IconArrowLeft, IconRefresh, type TablerIcon } from "@tabler/icons-react";
import { MobileNavButton } from "./chat/shell-parts.js";

interface AdminHeaderProps {
  title: string;
  description?: ReactNode;
  icon?: TablerIcon;
  back?: () => void;
  backLabel?: string;
  refresh?: () => void;
  refreshLabel?: string;
  busy?: boolean;
  actions?: ReactNode;
  status?: ReactNode;
}

export function AdminHeader({ title, icon: Icon, description, back, backLabel = "Back to conversations",
  refresh, refreshLabel = "Refresh", busy, actions, status }: AdminHeaderProps) {
  return <header className="chat-view-header admin-header">
    <div className="admin-header-nav">
      <MobileNavButton label="Open navigation" />
      {back && <Tooltip content={backLabel} render={
        <Button variant="ghost" shape="square" aria-label={backLabel} onClick={back}><IconArrowLeft size={18} aria-hidden="true" /></Button>
      } />}
    </div>
    {Icon && <span className="admin-header-icon"><Icon size={19} aria-hidden="true" /></span>}
    <div className="admin-heading">
      <h1 title={title}>{title}</h1>
      {description && <div className="admin-subtitle" title={typeof description === "string" ? description : undefined}>{description}</div>}
      {status}
    </div>
    {actions}
    {refresh && <Tooltip content={refreshLabel} render={
      <Button variant="ghost" shape="square" className="admin-refresh" aria-label={refreshLabel} aria-busy={busy} disabled={busy} onClick={refresh}>
        <IconRefresh size={18} aria-hidden="true" className={busy ? "activity-spinner" : undefined} />
      </Button>
    } />}
  </header>;
}

export function AdminPage({ children, ...header }: AdminHeaderProps & { children: ReactNode }) {
  return <div className="chat-view">
    <AdminHeader {...header} />
    <div className="chat-page-scroll"><div className="chat-page admin-page" aria-busy={header.busy}>
      {children}
    </div></div>
  </div>;
}
