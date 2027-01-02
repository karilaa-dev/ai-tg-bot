import { englishLanguageNames } from "../../locales.js";
import { useEffect, useState } from "react";
import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { IconBrain, IconChartBar, IconCube, IconDevices, IconLoader2, IconUser } from "@tabler/icons-react";
import { AdminPage } from "./admin-page.js";
import { ProfileUsage } from "./usage.js";
import { apiJson } from "./api.js";
import { userLabel, type WebUserProfile } from "../types.js";

const dateTime = (value: number) => new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const count = (value: number, one: string, many = `${one}s`) => `${value.toLocaleString()} ${value === 1 ? one : many}`;

function offset(minutes: number) {
  const sign = minutes < 0 ? "−" : "+";
  const abs = Math.abs(minutes);
  return `UTC${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

function interval(minutes: number | null) {
  if (minutes === null) return "Once";
  if (minutes % 1440 === 0) return minutes === 1440 ? "Every day" : minutes === 10080 ? "Every week" : `Every ${minutes / 1440} days`;
  if (minutes % 60 === 0) return minutes === 60 ? "Every hour" : `Every ${minutes / 60} hours`;
  return minutes === 1 ? "Every minute" : `Every ${minutes} minutes`;
}

/** A read-only view of one person's account, saved settings and activity. */
export function UserProfile({ userId, back, openThread, openMemories, openUsage, openMinecraft, openDevices }: {
  userId: number;
  back: () => void;
  openThread: (threadId: string) => void;
  openMemories: () => void;
  openUsage: () => void;
  openDevices: () => void;
  openMinecraft: () => void;
}) {
  const [data, setData] = useState<WebUserProfile | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    apiJson<WebUserProfile>(`/api/users/${userId}/profile`, { signal: controller.signal })
      .then(profile => { setData(profile); setError(""); }, (err: unknown) => { if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "Could not load this profile."); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [userId, revision]);

  const settings = data?.settings;
  const stats = data?.stats;
  const now = Date.now();
  return <AdminPage icon={IconUser} title="Profile" description={data ? userLabel(data.user) : `Telegram ID ${userId}`}
    back={back} refresh={() => setRevision(value => value + 1)} busy={loading}>
    {error && <div className="failure" role="alert">{error}<Button variant="secondary" size="sm" onClick={() => setRevision(value => value + 1)}>Retry</Button></div>}
    {!data && loading && <div className="loading inline-loading" role="status"><IconLoader2 className="activity-spinner" size={16} aria-hidden="true" /> Loading profile…</div>}
    {data && settings && stats && <>
      <section className="chat-settings-section" aria-labelledby="profile-account">
        <div className="profile-card-heading">
          <h2 id="profile-account">Account</h2>
          <div className="profile-badges">
            {data.admin && <Badge className="settings-badge" variant="primary">Admin</Badge>}
            <Badge className="settings-badge" variant={data.allowed ? "success" : "error"} appearance="dot">{data.allowed ? "Bot access" : "No bot access"}</Badge>
          </div>
        </div>
        <LayerCard className="chat-settings-card profile-card">
          <dl className="profile-fields">
            <dt>Name</dt><dd>{data.user.name || <span className="profile-empty">Not shared</span>}</dd>
            <dt>Username</dt><dd>{data.user.username ? <a href={`https://t.me/${encodeURIComponent(data.user.username)}`} target="_blank" rel="noreferrer noopener">@{data.user.username}</a> : <span className="profile-empty">None</span>}</dd>
            <dt>Telegram ID</dt><dd className="profile-mono">{data.user.id}</dd>
            <dt>Registered</dt><dd><time dateTime={new Date(data.registeredAt).toISOString()}>{dateTime(data.registeredAt)}</time></dd>
            <dt>Last active</dt><dd><time dateTime={new Date(data.lastActivity).toISOString()}>{dateTime(data.lastActivity)}</time></dd>
          </dl>
        </LayerCard>
      </section>
      <section className="chat-settings-section" aria-labelledby="profile-settings">
        <h2 id="profile-settings">Settings</h2>
        <LayerCard className="chat-settings-card profile-card">
          <dl className="profile-fields">
            <dt>Language</dt><dd>{englishLanguageNames[settings.language]}</dd>
            <dt>Time zone</dt><dd>{settings.timeZone ?? (settings.timezoneOffsetMinutes === null ? <span className="profile-empty">Not set</span> : "Fixed offset")}
              {settings.timezoneOffsetMinutes !== null && <span className="profile-secondary"> · {offset(settings.timezoneOffsetMinutes)}</span>}</dd>
            <dt>Streaming replies</dt><dd><Badge className="settings-badge" variant={settings.streaming ? "success" : "neutral"} appearance="dot">{settings.streaming ? "On" : "Off"}</Badge></dd>
            <dt>Memory</dt><dd><Badge className="settings-badge" variant={settings.memoryEnabled ? "success" : "neutral"} appearance="dot">{settings.memoryEnabled ? "On" : "Off"}</Badge></dd>
          </dl>
        </LayerCard>
      </section>
      <section className="chat-settings-section" aria-labelledby="profile-activity">
        <div className="profile-card-heading">
          <h2 id="profile-activity">Activity</h2>
          <div className="profile-badges">
            <Button variant="ghost" size="sm" onClick={openDevices}><IconDevices size={16} aria-hidden="true" /> Devices</Button>
            <Button variant="ghost" size="sm" onClick={openMemories}><IconBrain size={16} aria-hidden="true" /> Memories</Button>
            <Button variant="ghost" size="sm" onClick={openMinecraft}><IconCube size={16} aria-hidden="true" /> Minecraft</Button>
            <Button variant="ghost" size="sm" onClick={openUsage}><IconChartBar size={16} aria-hidden="true" /> Usage</Button>
          </div>
        </div>
        <LayerCard className="chat-settings-card profile-card">
          <dl className="profile-stats">
            <ProfileUsage key={revision} userId={userId} />
            <div><dt>Conversations</dt><dd>{stats.threads.toLocaleString()}</dd><p>{stats.webThreads.toLocaleString()} web · {stats.archivedThreads.toLocaleString()} archived</p></div>
            <div><dt>Messages</dt><dd>{stats.messages.toLocaleString()}</dd></div>
            <div><dt>Files</dt><dd>{stats.files.toLocaleString()}</dd></div>
            <div><dt>Saved memories</dt><dd>{stats.memories.toLocaleString()}</dd></div>
            <div><dt>Passkeys</dt><dd>{stats.passkeys.toLocaleString()}</dd></div>
          </dl>
        </LayerCard>
      </section>
      <section className="chat-settings-section" aria-labelledby="profile-schedules">
        <div className="profile-card-heading"><h2 id="profile-schedules">Scheduled chats</h2><span className="profile-secondary">{count(data.schedules.length, "schedule")}</span></div>
        <LayerCard className="chat-settings-card profile-card">
          {data.schedules.length ? <ul className="profile-schedules">{data.schedules.map(schedule => <li key={schedule.id}>
            <div className="profile-schedule-copy">
              <strong>{schedule.title}</strong>
              <span>{interval(schedule.intervalMinutes)} · {!schedule.enabled
                ? schedule.intervalMinutes === null && schedule.lastRunAt !== null ? "Done" : "Paused"
                : schedule.nextRunAt <= now ? "Overdue" : `Next ${dateTime(schedule.nextRunAt)}`}</span>
              <p>{schedule.prompt}</p>
            </div>
            <Button variant="secondary" size="sm" onClick={() => openThread(schedule.threadId)}>Open chat</Button>
          </li>)}</ul> : <p className="profile-empty">No scheduled chats.</p>}
        </LayerCard>
      </section>
    </>}
  </AdminPage>;
}
