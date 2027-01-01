// Call the PR's registered handlers and native processes. Never send a command
// through chat or the settings/alias shortcuts in the interactive dispatcher.
fn toybox_navigation(game: &mut crate::game::Game<'_>) {
    use crate::game::{
        Game,
        baritone::{self, Baritone},
        baritone_argument::Args,
        baritone_command as commands,
        baritone_elytra_behavior::firework_count,
        baritone_goals::{GoalBlock, GoalNear, GoalRef, rc},
        baritone_gworld::is_air_at,
        baritone_settings::Settings,
    };
    use std::{
        cell::RefCell,
        fs,
        panic::{AssertUnwindSafe, catch_unwind},
        time::{Duration, Instant},
    };

    enum Travel {
        Walk { goal: GoalRef, timed: bool },
        Flight { target: [i32; 3], airborne: bool },
        Work(&'static str),
    }
    struct Active {
        id: String,
        route: Travel,
        until: Instant,
        saved: Settings,
    }
    thread_local! {
        static ACTIVE: RefCell<Option<Active>> = const { RefCell::new(None) };
    }

    fn target(word: &str) -> bool {
        let name = word.strip_prefix("minecraft:").unwrap_or(word);
        !name.is_empty()
            && name
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
            && !name.ends_with("_ore")
            && name != "ancient_debris"
    }

    fn command(
        b: &mut Baritone,
        game: &mut Game<'_>,
        feet: [i32; 3],
        line: &str,
    ) -> std::result::Result<Travel, &'static str> {
        let mut args = Args::parse(line);
        let verb = args.optional_string().ok_or("invalid")?;
        args.forget_consumed();
        let words = args.rest();
        if words.len() > 16 || words.iter().any(|w| w.len() > 106) {
            return Err("invalid");
        }
        // Let Baritone parse its own selectors and coordinates. Bound expensive
        // operations here, before a handler can start changing the world.
        let process = match verb.as_str() {
            "mine" => {
                let mut blocks = args.clone();
                if blocks.try_int().is_some_and(|n| !(1..=2304).contains(&n)) {
                    return Err("invalid");
                }
                let names = blocks.rest();
                if names.is_empty() || !names.iter().all(|w| target(w)) {
                    return Err("invalid");
                }
                b.core
                    .settings
                    .set("allowBreakAnyway", &names.join(","))
                    .map_err(|_| "disabled")?;
                "mine"
            }
            "farm"
                if words.is_empty()
                    || matches!(&words[..], [n] if matches!(n.parse::<u8>(), Ok(1..=64))) =>
            {
                "farm"
            }
            "follow" | "pickup" => "follow",
            "goto" if matches!(&words[..], [w] if !commands::looks_relative(w) && target(w)) => {
                "get to block"
            }
            "goto" | "explore" => {
                let axes: &[usize] = match (verb.as_str(), words.len()) {
                    ("explore", 0) => &[],
                    ("goto", 1) => &[1],
                    (_, 2) => &[0, 2],
                    ("goto", 3) => &[0, 1, 2],
                    _ => return Err("invalid"),
                };
                for (word, &axis) in words.iter().zip(axes) {
                    let n = commands::relative(word, feet[axis]).ok_or("invalid")?;
                    if n.abs_diff(feet[axis]) > 20_000
                        || n.unsigned_abs() > 29_999_984
                        || (axis == 1 && !(-2048..=2047).contains(&n))
                    {
                        return Err("too-far");
                    }
                }
                if verb == "goto" { "" } else { "explore" }
            }
            "axis" | "surface" => "",
            "thisway" if matches!(&words[..], [d] if d.parse::<f64>().is_ok_and(|n| n.abs() <= 20_000.0)) => {
                ""
            }
            "tunnel" => {
                let process = if words.is_empty() {
                    "custom goal"
                } else {
                    let mut dims = args.clone();
                    match (dims.try_int(), dims.try_int(), dims.try_int()) {
                        (Some(h @ 2..=16), Some(w @ 1..=16), Some(d @ 1..=256))
                            if words.len() == 3 && h * w * (d + 1) <= 4096 =>
                        {
                            "builder"
                        }
                        _ => return Err("invalid"),
                    }
                };
                b.core
                    .settings
                    .set("allowBreak", "true")
                    .map_err(|_| "disabled")?;
                process
            }
            _ => return Err("invalid"),
        };
        let cmd = commands::find(&verb).ok_or("disabled")?;
        catch_unwind(AssertUnwindSafe(|| (cmd.run)(b, game, &mut args)))
            .map_err(|_| "failed")?
            .map_err(|_| "invalid")?;
        if !process.is_empty() {
            return Ok(Travel::Work(process));
        }
        // axis and thisway only set the custom goal in the interactive client.
        if matches!(verb.as_str(), "axis" | "thisway") {
            b.procs.goal.path();
        }
        if let Some(goal) = b.procs.goal.goal() {
            return Ok(Travel::Walk {
                goal: goal.clone(),
                timed: true,
            });
        }
        if verb == "surface" && feet[1] > 63 && is_air_at(game, [feet[0], feet[1] + 1, feet[2]]) {
            return Ok(Travel::Walk {
                goal: rc(GoalBlock(feet)),
                timed: true,
            });
        }
        Err("unreachable")
    }

    fn start(
        b: &mut Baritone,
        game: &mut Game<'_>,
        args: &str,
    ) -> std::result::Result<(Travel, Instant), &'static str> {
        let feet = b.core.player_feet(game).ok_or("unavailable")?;
        if game.riding.is_some() {
            return Err("mounted");
        }
        for setting in [
            "allowBreak",
            "allowPlace",
            "rightClickContainerOnArrival",
            "enterPortal",
            "disconnectOnArrival",
            "exploreForBlocks",
        ] {
            b.core
                .settings
                .set(setting, "false")
                .map_err(|_| "disabled")?;
        }
        b.core
            .settings
            .set("allowBreakAnyway", "")
            .map_err(|_| "disabled")?;
        let now = Instant::now();
        if let Some(request) = args.strip_prefix("baritone ") {
            let (seconds, line) = request.split_once(' ').ok_or("invalid")?;
            let Ok(seconds @ 1..=60) = seconds.parse::<u64>() else {
                return Err("invalid");
            };
            return Ok((
                command(b, game, feet, line)?,
                now + Duration::from_secs(seconds),
            ));
        }
        let flight = args.strip_prefix("elytra ");
        let values = flight
            .unwrap_or(args)
            .split(' ')
            .map(str::parse::<i32>)
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|_| "invalid")?;
        let [x, y, z, ..] = values[..] else {
            return Err("invalid");
        };
        let target = [x, y, z];
        // Keep the squared distance in GoalNear inside i32.
        if feet.iter().zip(target).any(|(a, b)| a.abs_diff(b) > 20_000) {
            return Err("too-far");
        }
        let route = if flight.is_some() {
            let wings = game.armor[1].as_ref().is_some_and(|s| {
                &*s.item == "minecraft:elytra"
                    && game.res.items().get(&s.item).is_some_and(|item| {
                        item.max_damage as i32 - s.damage as i32
                            > b.core.settings.int("elytraMinimumDurability")
                    })
            });
            if !wings {
                return Err("equip-elytra");
            }
            if firework_count(game) <= b.core.settings.int("elytraMinFireworksBeforeLanding") as u32
            {
                return Err("need-rockets");
            }
            let grounded = game.player.as_ref().is_some_and(|p| p.ground.on_ground);
            b.core
                .settings
                .set("elytraAutoJump", if grounded { "true" } else { "false" })
                .map_err(|_| "disabled")?;
            b.procs
                .elytra
                .path_to(&mut b.core, game, &rc(GoalBlock(target)))
                .map_err(|_| "unreachable")?;
            Travel::Flight {
                target,
                airborne: false,
            }
        } else {
            let [_, _, _, near @ 0..=9] = values[..] else {
                return Err("invalid");
            };
            let goal = rc(GoalNear(target, near));
            b.procs.goal.set_goal_and_path(goal.clone());
            Travel::Walk { goal, timed: false }
        };
        Ok((route, now + Duration::from_secs(60)))
    }

    fn status(b: &mut Baritone, game: &Game<'_>, work: &mut Active) -> Option<&'static str> {
        let elapsed = Instant::now() >= work.until;
        let arrived = match &mut work.route {
            Travel::Work(process) => {
                // The inventory pauser stays registered even when idle. Only
                // watch the selected process, and do not infer task success.
                if elapsed {
                    return Some("elapsed");
                }
                return (!b.procs.by_name(process).is_some_and(|p| p.is_active()))
                    .then_some("inactive");
            }
            Travel::Walk { goal, timed } => {
                if !elapsed && (b.procs.goal.goal().is_some() || b.core.pathing_busy()) {
                    return None;
                }
                let reached = b.core.player_feet(game).is_some_and(|p| goal.is_in_goal(p));
                // A sliced job can still make progress when its time runs out.
                // Ordinary travel requires arrival before the next step.
                if elapsed && *timed && !reached {
                    return Some("elapsed");
                }
                reached
            }
            Travel::Flight { target, airborne } => {
                let player = game.player.as_ref();
                *airborne |= player.is_some_and(|p| p.fall_flying);
                let landed =
                    *airborne && player.is_some_and(|p| !p.fall_flying && p.ground.on_ground);
                if !elapsed && !landed && b.procs.elytra.behavior().is_some() {
                    return None;
                }
                landed
                    && player.is_some_and(|p| {
                        (p.position.x - f64::from(target[0]) - 0.5)
                            .hypot(p.position.z - f64::from(target[2]) - 0.5)
                            <= 16.0
                            && (p.position.y - f64::from(target[1])).abs() <= 4.0
                    })
            }
        };
        Some(if arrived { "arrived" } else { "unreachable" })
    }

    let dir = std::path::Path::new("horizon-mod-data/toybox_identity");
    let finish = |id: &str, status: &str| {
        if fs::write(dir.join("reply.tmp"), format!("{id} {status}")).is_ok() {
            let _ = fs::rename(dir.join("reply.tmp"), dir.join("reply"));
        }
    };
    ACTIVE.with_borrow_mut(|active| {
        // Claim before reading so we never remove a concurrent stop.
        let claimed = dir.join("claimed");
        let line = if fs::rename(dir.join("goal"), &claimed).is_ok() {
            let line = fs::read_to_string(&claimed).ok();
            let _ = fs::remove_file(&claimed);
            line
        } else {
            None
        };
        let request = line.as_deref().and_then(|line| line.split_once(' '));
        // The native entities command omits player identities. Resolve only the
        // observed entity IDs through the same profile table Baritone uses.
        if let Some((id, ids)) = request.and_then(|(id, args)| Some((id, args.strip_prefix("players ")?))) {
            let players: Vec<_> = ids.split_whitespace().take(40).filter_map(|word| {
                let entity = word.parse::<u32>().ok()?;
                let name = game.remote_player_name(entity)?;
                let uuid = game.remote_player_uuid(entity)?;
                Some(serde_json::json!({"id": entity, "name": name, "uuid": format!("{uuid:032x}")}))
            }).collect();
            return finish(id, &serde_json::Value::Array(players).to_string());
        }
        if request.is_none() && active.is_none() {
            return;
        }
        if baritone::with(game, |b, game| {
            let done = if request.is_none() {
                let Some(result) = active.as_mut().and_then(|work| status(b, game, work)) else {
                    return;
                };
                Some(result)
            } else {
                None
            };
            b.force_cancel(game);
            if let Some(work) = active.take() {
                b.core.settings = work.saved;
                if let Some(result) = done {
                    return finish(&work.id, result);
                }
            }
            let Some((id, args)) = request else { return };
            if args == "stop" {
                return finish(id, "stopped");
            }
            let saved = b.core.settings.clone();
            match start(b, game, args) {
                Ok((route, until)) => {
                    *active = Some(Active {
                        id: id.to_owned(),
                        route,
                        until,
                        saved,
                    })
                }
                Err(error) => {
                    b.force_cancel(game);
                    b.core.settings = saved;
                    finish(id, error);
                }
            }
        })
        .is_none()
        {
            if let Some((id, _)) = request {
                finish(id, "disabled");
            }
        }
    });
}
