// The worker has already pinned the TCP endpoint. Virtual hosts still need
// the owner's original address in the Minecraft login handshake.
fn toybox_handshake(
    result: horizon_protocol::Result<(Connection, String, u16)>,
) -> horizon_protocol::Result<(Connection, String, u16)> {
    result.map(|(socket, host, port)| {
        let host = std::env::var("TOYBOX_SERVER_HOST").unwrap_or(host);
        let port = std::env::var("TOYBOX_SERVER_PORT")
            .ok()
            .and_then(|p| p.parse().ok())
            .unwrap_or(port);
        (socket, host, port)
    })
}
