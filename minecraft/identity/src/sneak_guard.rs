// A sneaking placement waits for the lower eye position. Use the state
// Horizon captured at dispatch until the actual click, never afterwards.
// Returning a completed task lets Horizon release the held key normally.
fn toybox_sneak_guard(
    game: &mut crate::game::Game<'_>,
    kind: &mut TaskKind,
) -> std::ops::ControlFlow<Option<Value>> {
    if let TaskKind::Click {
        pos: Some([x, y, z]),
        before: Some(before),
        place: true,
        sneak: Some(sneak),
        ..
    } = kind
        && sneak.click_tick.is_some()
        && (!game.world.chunks.contains_key(&(*x >> 4, *z >> 4))
            || game.world.block(*x, *y, *z) != *before)
    {
        return std::ops::ControlFlow::Break(Some(serde_json::json!({
            "error": "Toybox target changed before edit"
        })));
    }
    std::ops::ControlFlow::Continue(())
}
