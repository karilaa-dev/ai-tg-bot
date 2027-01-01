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
        baritone_schematic::{BlockSpec, StaticSchematic},
        baritone_schematic_legacy::legacy_block_name,
        baritone_settings::Settings,
    };
    use std::{
        cell::RefCell,
        fs,
        panic::{AssertUnwindSafe, catch_unwind},
        time::{Duration, Instant},
    };

    enum Travel {
        Walk {
            goal: GoalRef,
            timed: bool,
        },
        Flight {
            target: [i32; 3],
            airborne: bool,
        },
        Work(&'static str),
        Build {
            cells: Vec<([i32; 3], BlockSpec)>,
            progress: ([i32; 3], usize),
            changed: Instant,
        },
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

    // Use Baritone's file builder directly. The host selects and validates
    // the requested room. No user paths, NBT, commands or sign text enter
    // the authenticated client's filesystem through a builder argument.
    fn build(
        b: &mut Baritone,
        game: &mut Game<'_>,
        feet: [i32; 3],
        data: &str,
    ) -> std::result::Result<Travel, &'static str> {
        if data.len() > 524_288 {
            return Err("too-large");
        }
        let cells: Vec<([i32; 3], String)> = serde_json::from_str(data).map_err(|_| "invalid")?;
        if cells.is_empty() || cells.len() > 4096 {
            return Err("invalid");
        }
        let mut origin = cells[0].0;
        let mut end = origin;
        for (pos, _) in &cells {
            for i in 0..3 {
                if pos[i].abs_diff(feet[i]) > 20_000
                    || pos[i].unsigned_abs() > 29_999_984
                    || (i == 1 && !(-2048..=2047).contains(&pos[i]))
                {
                    return Err("too-far");
                }
                origin[i] = origin[i].min(pos[i]);
                end[i] = end[i].max(pos[i]);
            }
        }
        let size = [0, 1, 2].map(|i| end[i] - origin[i] + 1);
        if size.iter().any(|n| *n > 128) || size.iter().product::<i32>() > 65536 {
            return Err("too-large");
        }
        let name = "Toybox".to_string();
        let mut scheme = StaticSchematic {
            name: name.clone(),
            size,
            blocks: vec![None; size.iter().product::<i32>() as usize],
        };
        let mut expected = Vec::with_capacity(cells.len());
        for (pos, state) in cells {
            let spec = if let Some(id) = state.strip_prefix("legacy:") {
                BlockSpec::named(legacy_block_name(id.parse().map_err(|_| "invalid")?))
            } else {
                BlockSpec::parse(&state)
            };
            let at = scheme.index([0, 1, 2].map(|i| pos[i] - origin[i]));
            if spec.is_air() || scheme.blocks[at].is_some() {
                return Err("invalid-block");
            }
            let resolved = b
                .core
                .states
                .resolve(&spec.name, &spec.props)
                .ok_or("unknown-block")?;
            if !spec.props.iter().all(|(k, v)| {
                resolved
                    .props
                    .iter()
                    .any(|(key, value)| key.as_ref() == k.as_str() && value.as_ref() == v.as_str())
            }) {
                return Err("unknown-state");
            }
            scheme.blocks[at] = Some(spec.clone());
            expected.push((pos, spec));
        }
        // Otherwise BuilderProcess may break existing blocks *even with*
        // allowBreak=false. The normal walking restrictions stay in force.
        b.core
            .settings
            .set("buildIgnoreExisting", "true")
            .map_err(|_| "disabled")?;
        // On wide builds complete supports before closing walls and roofs.
        // A small span can use a newly placed lintel to finish a pillar.
        // Forcing that work into separate layers can remove the last step.
        let span = f64::from(size[0] - 1).hypot(f64::from(size[2] - 1));
        if span > b.core.settings.float("blockReachDistance") {
            b.core
                .settings
                .set("buildInLayers", "true")
                .map_err(|_| "disabled")?;
        }
        b.procs
            .build
            .build_file(&mut b.core, game, name, scheme, origin);
        Ok(Travel::Build {
            progress: (feet, expected.len()),
            cells: expected,
            changed: Instant::now(),
        })
    }

    fn report(game: &Game<'_>, cells: &[([i32; 3], BlockSpec)], status: &str) -> String {
        let (mut matched, mut missing, mut occupied, mut unloaded) = (0, 0, 0, 0);
        let mut samples = Vec::new();
        for (pos, spec) in cells {
            let [x, y, z] = *pos;
            let found = if !game.world.chunks.contains_key(&(x >> 4, z >> 4)) {
                unloaded += 1;
                "unloaded".to_owned()
            } else {
                let id = game.world.block(x, y, z);
                let state = game.block_state_string(id).unwrap_or_else(|| "?".into());
                let block = BlockSpec::parse(&state);
                if block.name == spec.name && spec.props.iter().all(|p| block.props.contains(p)) {
                    matched += 1;
                    continue;
                }
                if block.is_air() {
                    missing += 1;
                } else {
                    occupied += 1;
                }
                state
            };
            if samples.len() < 6 {
                samples.push(serde_json::json!({"pos": pos, "wanted": spec.name, "found": found}));
            }
        }
        serde_json::json!({
            "status": status, "total": cells.len(), "matched": matched, "missing": missing,
            "occupied": occupied, "unloaded": unloaded, "samples": samples
        })
        .to_string()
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
            let route = if let Some(data) = line.strip_prefix("build ") {
                catch_unwind(AssertUnwindSafe(|| build(b, game, feet, data)))
                    .map_err(|_| "failed")??
            } else {
                command(b, game, feet, line)?
            };
            return Ok((route, now + Duration::from_secs(seconds)));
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
            Travel::Build {
                progress, changed, ..
            } => {
                // Give control back promptly when we cannot reach a face.
                // A distant approach counts. Shuffling between adjacent
                // cells without placing anything must not reset the clock.
                if let Some(feet) = b.core.player_feet(game) {
                    let now = (feet, b.procs.build.incorrect().count());
                    if progress.1 != now.1 || (0..3).any(|i| feet[i].abs_diff(progress.0[i]) >= 2) {
                        *progress = now;
                        *changed = Instant::now();
                    }
                }
                return if b.procs.build.is_paused() {
                    Some("paused")
                } else if elapsed {
                    Some("elapsed")
                } else if changed.elapsed() >= Duration::from_secs(6) {
                    Some("stalled")
                } else {
                    (!b.procs.by_name("builder").is_some_and(|p| p.is_active()))
                        .then_some("inactive")
                };
            }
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

    // Horizon normally waits up to a second for drops after *each* break.
    // A stationary player cannot pick up remote drops. Keep four ticks to
    // observe them, retain the full window for nearby pickups, and never
    // change the time spent mining or the server's block confirmation.
    if let Some(p) = &game.player
        && let Some(task) = &mut game.agent.task
        && let crate::game::agent::TaskKind::Break(b) = &mut task.kind
        && let Some(until) = &mut b.collect_until
    {
        let [x, y, z] = b.pos.map(|c| f64::from(c) + 0.5);
        if (p.position.x - x).hypot(p.position.z - z) > 2.5 || (p.position.y + 0.9 - y).abs() > 3.0
        {
            *until = (*until).min(b.broke_tick + 4);
        }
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
        if let Some((id, ids)) =
            request.and_then(|(id, args)| Some((id, args.strip_prefix("players ")?)))
        {
            let players: Vec<_> = ids
                .split_whitespace()
                .take(40)
                .filter_map(|word| {
                    let entity = word.parse::<u32>().ok()?;
                    let name = game.remote_player_name(entity)?;
                    let uuid = game.remote_player_uuid(entity)?;
                    let m = game.mobs.iter().find(|m| {
                        m.id == entity && !m.removed && m.kind.id == "minecraft:player"
                    })?;
                    let (yaw, pitch) = (m.head_yaw, m.head_pitch);
                    let p = m.position;
                    let eye = [p.x, p.y + m.eye_height(), p.z];
                    if !yaw.is_finite() || !pitch.is_finite() || !eye.iter().all(|v| v.is_finite())
                    {
                        return None;
                    }
                    // Server rotations are quantized and interpolated. This is
                    // a block-ray estimate, distinct from the feet-level front.
                    let ray = crate::game::view_vector(yaw, pitch);
                    let aim = game
                        .clip_crosshair_ray(eye, ray, 5.0)
                        .map(|hit| serde_json::json!({"pos": hit.pos, "face": hit.face}));
                    Some(serde_json::json!({
                        "id": entity, "name": name, "uuid": format!("{uuid:032x}"),
                        "pos": [p.x, p.y, p.z], "yaw": yaw, "pitch": pitch, "aim": aim
                    }))
                })
                .collect();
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
                    if let Travel::Build { cells, .. } = &work.route {
                        return finish(&work.id, &report(game, cells, result));
                    }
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
