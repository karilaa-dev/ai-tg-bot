// Baritone chooses a face before Horizon runs its queued and held clicks.
// The crosshair can move in between, or the next click can hit the block
// just placed. Spend each additive builder click at most once, on its
// intended support face, with the chosen slot and an empty destination.
fn toybox_builder_use(game: &mut crate::game::Game<'_>) -> std::ops::ControlFlow<()> {
    use crate::game::{baritone, baritone_gworld::is_air_at};
    use std::ops::ControlFlow::{Break, Continue};

    baritone::with(game, |b, game| {
        if !b.core.settings.flag("buildIgnoreExisting") {
            return Continue(());
        }
        let Some((support, side, slot)) = b.procs.build.additive_click.take() else {
            return Break(());
        };
        let target = [0, 1, 2].map(|i| support[i] + side[i]);
        if game.selected == slot
            && game.held().is_some()
            && game
                .pick()
                .is_some_and(|hit| hit.pos == support && hit.face == side)
            && !game.remote_use_targets_entity()
            && is_air_at(game, target)
        {
            Continue(())
        } else {
            Break(())
        }
    })
    .unwrap_or(Continue(()))
}
