import { useMemo, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { IconChartBar, IconCube, IconLock } from "@tabler/icons-react";
import { AdminHeader } from "./admin-page.js";
import { apiFetch, apiJson } from "./api.js";
import { MinecraftConversation } from "./chat/minecraft.js";
import { MinecraftReads } from "./chat/minecraft-reads.js";
import { useMinecraftStrings } from "./chat/minecraft-strings.js";
import { MinecraftCosts } from "./usage.js";

export function AdminMinecraft({ userId, name, back }: { userId: number; name: string; back: () => void }) {
  const [days, setDays] = useState(7);
  const reads = useMemo(() => ({ endpoint: `/api/users/${userId}/minecraft`, fetch: apiFetch, json: apiJson }), [userId]);
  const t = useMinecraftStrings();
  return <MinecraftReads.Provider value={reads}>
    <MinecraftConversation admin={{
      header: (snap, showCosts, selected) => <AdminHeader icon={IconCube} back={back}
        title={snap?.profile ? `Minecraft · ${snap.profile.name}` : "Minecraft"}
        description={<><bdi>{name}</bdi>{snap?.board && <> · <span data-online={snap.board.player === "online"}>{t[snap.board.player]}</span> · {snap.server?.address}</>}</>}
        actions={<div className="admin-thread-marks">
          <span className="admin-read-only"><IconLock size={15} aria-hidden="true" /><span>Read only</span></span>
          {snap?.board && <Button size="sm" variant={selected ? "primary" : "secondary"} onClick={showCosts} aria-pressed={selected}
            icon={<IconChartBar size={16} aria-hidden="true" />}>Costs</Button>}
        </div>} />,
      costs: snap => <MinecraftCosts userId={userId} days={days} setDays={setDays} schedule={snap.board?.schedule} />,
    }} />
  </MinecraftReads.Provider>;
}
