// Use the PR's own goal and flight processes. Never submit #commands to chat.
fn toybox_navigation(game: &mut crate::game::Game<'_>) {
    use crate::game::{
        baritone,
        baritone_elytra_behavior::firework_count,
        baritone_goals::{GoalBlock, GoalNear, GoalRef, rc},
    };
    use std::{cell::RefCell, fs};

    enum Travel {
        Walk(GoalRef),
        Flight { target: [i32; 3], airborne: bool },
    }
    thread_local! {
        static ACTIVE: RefCell<Option<(String, Travel)>> = const { RefCell::new(None) };
    }
    let dir = std::path::Path::new("horizon-mod-data/toybox_identity");
    let request = dir.join("goal");
    let finish = |id: &str, status: &str| {
        if fs::write(dir.join("reply.tmp"), format!("{id} {status}")).is_ok() {
            let _ = fs::rename(dir.join("reply.tmp"), dir.join("reply"));
        }
    };
    ACTIVE.with_borrow_mut(|active| {
        // Claim before reading so we never remove a concurrent stop.
        let claimed = dir.join("claimed");
        if fs::rename(&request, &claimed).is_ok() {
            let Ok(line) = fs::read_to_string(&claimed) else {
                return;
            };
            let _ = fs::remove_file(&claimed);
            let Some((id, args)) = line.split_once(' ') else {
                return;
            };
            *active = None;
            if baritone::with(game, |b, game| {
                b.force_cancel(game);
                if args == "stop" {
                    return finish(id, "stopped");
                }
                let flight = args.strip_prefix("elytra ");
                let Ok(values) = flight
                    .unwrap_or(args)
                    .split(' ')
                    .map(str::parse::<i32>)
                    .collect::<std::result::Result<Vec<_>, _>>()
                else {
                    return finish(id, "invalid");
                };
                let [x, y, z, ..] = values[..] else {
                    return finish(id, "invalid");
                };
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
                if game.riding.is_some() {
                    return finish(id, "mounted");
                }
                // Keep the squared distance in GoalNear inside i32.
                if feet.iter().zip(target).any(|(a, b)| a.abs_diff(b) > 20_000) {
                    return finish(id, "too-far");
                }
                let route = if flight.is_some() {
                    // Do not walk off a ledge without usable wings and a rocket reserve.
                    let wings = game.armor[1].as_ref().is_some_and(|s| {
                        &*s.item == "minecraft:elytra"
                            && game.res.items().get(&s.item).is_some_and(|item| {
                                item.max_damage as i32 - s.damage as i32
                                    > b.core.settings.int("elytraMinimumDurability")
                            })
                    });
                    if !wings {
                        return finish(id, "equip-elytra");
                    }
                    if firework_count(game)
                        <= b.core.settings.int("elytraMinFireworksBeforeLanding") as u32
                    {
                        return finish(id, "need-rockets");
                    }
                    let goal = rc(GoalBlock(target));
                    let grounded = game.player.as_ref().is_some_and(|p| p.ground.on_ground);
                    if b.core
                        .settings
                        .set("elytraAutoJump", if grounded { "true" } else { "false" })
                        .is_err()
                        || b.procs.elytra.path_to(&mut b.core, game, &goal).is_err()
                    {
                        return finish(id, "unreachable");
                    }
                    Travel::Flight {
                        target,
                        airborne: false,
                    }
                } else {
                    let [_, _, _, near] = values[..] else {
                        return finish(id, "invalid");
                    };
                    let goal = rc(GoalNear(target, near));
                    b.procs.goal.set_goal_and_path(goal.clone());
                    Travel::Walk(goal)
                };
                *active = Some((id.to_owned(), route));
            })
            .is_none()
            {
                finish(id, "disabled");
            }
        } else if let Some((id, route)) = active {
            let done = baritone::with(game, |b, game| {
                let arrived = match route {
                    Travel::Walk(goal) => {
                        if b.procs.goal.goal().is_some() || b.core.pathing_busy() {
                            return false;
                        }
                        b.core.player_feet(game).is_some_and(|p| goal.is_in_goal(p))
                    }
                    Travel::Flight { target, airborne } => {
                        let player = game.player.as_ref();
                        *airborne |= player.is_some_and(|p| p.fall_flying);
                        let landed = *airborne
                            && player.is_some_and(|p| !p.fall_flying && p.ground.on_ground);
                        if !landed && b.procs.elytra.behavior().is_some() {
                            return false;
                        }
                        // The flight process finds safe ground nearby, not an exact foot block.
                        landed
                            && player.is_some_and(|p| {
                                (p.position.x - f64::from(target[0]) - 0.5)
                                    .hypot(p.position.z - f64::from(target[2]) - 0.5)
                                    <= 16.0
                                    && (p.position.y - f64::from(target[1])).abs() <= 4.0
                            })
                    }
                };
                b.force_cancel(game);
                finish(id, if arrived { "arrived" } else { "unreachable" });
                true
            });
            if done != Some(false) {
                if done.is_none() {
                    finish(id, "disabled");
                }
                *active = None;
            }
        }
    });
}
