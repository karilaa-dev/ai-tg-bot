// Validate the observation on the game thread, immediately before Horizon
// dispatches the native action. No server update can run between the two.
fn toybox_edit_guard(
    game: &mut crate::game::Game<'_>,
    words: &[&str],
) -> std::ops::ControlFlow<Result<Handled>> {
    use std::ops::ControlFlow::{Break, Continue};
    let ["break" | "place", x, y, z, flags @ ..] = words else {
        return Continue(());
    };
    let Some(expected) = flags.iter().find_map(|s| s.strip_prefix("--toybox-state=")) else {
        return Continue(());
    };
    if let (Ok(x), Ok(y), Ok(z)) = (x.parse::<i32>(), y.parse::<i32>(), z.parse::<i32>())
        && game.world.chunks.contains_key(&(x >> 4, z >> 4))
        && game.state_string(game.world.block(x, y, z)) == expected
    {
        return Continue(());
    }
    Break(Err("Toybox target changed before edit".into()))
}
