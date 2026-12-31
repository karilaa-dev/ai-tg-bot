//! The control socket only reports rendered chat. Keep authentication tied to
//! Horizon's player packets and its live UUID table, never to a display name.
use mod_api::{
    ChatFilter, ClientChatReceivedEvent, ClientConnectPreEvent, ClientHost, ClientTickPreEvent,
    ConfigPath, Flow, Hooks,
};
use serde_json::json;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};

#[derive(Default)]
pub struct Mod {
    connected: AtomicBool,
    ticks: AtomicU64,
    serial: AtomicU64,
}

fn write(host: &dyn ClientHost, name: &str, data: serde_json::Value) {
    let path = ConfigPath::new(name).unwrap();
    let _ = host.data_files().write(&path, data.to_string().as_bytes());
}

#[mod_api::horizon_mod]
impl Hooks for Mod {
    fn client_connect_pre(&self, _: &dyn ClientHost, _: &mut ClientConnectPreEvent<'_>) -> Flow {
        // The worker resolved and approved exactly one destination. No transfers.
        if self.connected.swap(true, Relaxed) {
            Flow::Cancel
        } else {
            Flow::Continue
        }
    }

    fn client_tick_pre(&self, host: &mut dyn ClientHost, _: &mut ClientTickPreEvent) {
        if self.ticks.fetch_add(1, Relaxed) % 20 != 0 {
            return;
        }
        let Some(me) = host.local_player() else {
            return;
        };
        let Some(infos) = host.client_session().client_player_infos() else {
            return;
        };
        let players: Vec<_> = infos
            .iter()
            .map(|p| json!({"uuid": format!("{:032x}", p.player.uuid), "name": p.player.name}))
            .collect();
        write(
            host,
            "players.json",
            json!({"uuid": format!("{:032x}", me.uuid()), "players": players}),
        );
    }

    fn client_chat_received(
        &self,
        host: &mut dyn ClientHost,
        event: &mut ClientChatReceivedEvent<'_>,
    ) -> Flow {
        if event.overlay {
            return Flow::Continue;
        }
        let row = match (event.player_message, event.chat_type) {
            (
                Some(message),
                Some(
                    kind @ ("minecraft:chat"
                    | "minecraft:msg_command_incoming"
                    | "minecraft:msg_command_outgoing"),
                ),
            ) if event.sender != 0 && matches!(message.filter, ChatFilter::PassThrough) => {
                let name = host
                    .client_session()
                    .client_player_info(event.sender)
                    .map(|i| i.player.name);
                json!({"uuid": format!("{:032x}", event.sender), "name": name,
                    "text": message.body, "signed": message.signed, "timestamp": message.timestamp_ms,
                    "whisper": kind != "minecraft:chat", "outgoing": kind == "minecraft:msg_command_outgoing"})
            }
            _ => json!({"text": event.message.plain()}),
        };
        let n = self.serial.fetch_add(1, Relaxed);
        write(host, &format!("chat-{n:016}.json"), row);
        Flow::Continue
    }
}
