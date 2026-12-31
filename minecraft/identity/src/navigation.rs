// This is inserted alongside the PR's tick hook. Use the same goal process as
// #goto directly, so a missing or disabled mod can never send a chat command.
fn toybox_navigation(game: &mut crate::game::Game<'_>) {
    use crate::game::{
        baritone,
        baritone_goals::{GoalNear, GoalRef, rc},
    };
    use std::{cell::RefCell, fs};

    thread_local! {
        static WALK: RefCell<Option<(String, GoalRef)>> = const { RefCell::new(None) };
    }
    let dir = std::path::Path::new("horizon-mod-data/toybox_identity");
    let request = dir.join("goal");
    let finish = |id: &str, status: &str| {
        if fs::write(dir.join("reply.tmp"), format!("{id} {status}")).is_ok() {
            let _ = fs::rename(dir.join("reply.tmp"), dir.join("reply"));
        }
    };
    WALK.with_borrow_mut(|walk| {
        // Claim this request before reading. A concurrent stop belongs to
        // the next tick, and must not be removed with the previous request.
        let claimed = dir.join("claimed");
        if fs::rename(&request, &claimed).is_ok() {
            let Ok(line) = fs::read_to_string(&claimed) else {
                return;
            };
            let _ = fs::remove_file(&claimed);
            let Some((id, args)) = line.split_once(' ') else {
                return;
            };
            *walk = None;
            if baritone::with(game, |b, game| {
                b.force_cancel(game);
                if args == "stop" {
                    return finish(id, "stopped");
                }
                let Ok(values) = args
                    .split(' ')
                    .map(str::parse::<i32>)
                    .collect::<std::result::Result<Vec<_>, _>>()
                else {
                    return;
                };
                let [x, y, z, near] = values[..] else { return };
                // Navigation alone must never excavate a path or scaffold.
                for setting in ["allowBreak", "allowPlace"] {
                    if b.core.settings.set(setting, "false").is_err() {
                        return finish(id, "disabled");
                    }
                }
                let target = [x, y, z];
                let Some(feet) = b.core.player_feet(game) else {
                    return finish(id, "unavailable");
                };
                // Keep the squared distance in GoalNear inside i32.
                if feet.iter().zip(target).any(|(a, b)| a.abs_diff(b) > 20_000) {
                    return finish(id, "too-far");
                }
                let goal = rc(GoalNear(target, near));
                b.procs.goal.set_goal_and_path(goal.clone());
                *walk = Some((id.to_owned(), goal));
            })
            .is_none()
            {
                finish(id, "disabled");
            }
        } else if let Some((id, goal)) = walk {
            let done = baritone::with(game, |b, game| {
                // Backfill stays registered even when idle. Track only our goal.
                if b.procs.goal.goal().is_some() || b.core.pathing_busy() {
                    return false;
                }
                let arrived = b.core.player_feet(game).is_some_and(|p| goal.is_in_goal(p));
                b.force_cancel(game);
                finish(id, if arrived { "arrived" } else { "unreachable" });
                true
            });
            if done != Some(false) {
                if done.is_none() {
                    finish(id, "disabled");
                }
                *walk = None;
            }
        }
    });
}
