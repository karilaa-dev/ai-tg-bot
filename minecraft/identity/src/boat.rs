// Boats are client-driven. Let Horizon handle collisions, physics and packets
// exactly as it does for a player holding the movement keys.
fn toybox_boat(game: &mut crate::game::Game<'_>) {
    use crate::game::{Game, Screen, agent::yaw_pitch};
    use horizon_client::held::Source;
    use horizon_gameplay::boats::Boat;
    use serde_json::json;
    use std::{cell::RefCell, collections::VecDeque, fs};
    use winit::keyboard::KeyCode::{KeyA, KeyD, KeyS, KeyW, ShiftLeft};

    struct Trip {
        request: String,
        boat: u32,
        points: VecDeque<[f64; 2]>,
        boarded: bool,
        ticks: u16,
        best: f64,
        stalled: u8,
        leaving: Option<(&'static str, u8)>,
    }
    thread_local! {
        static TRIP: RefCell<Option<Trip>> = const { RefCell::new(None) };
    }

    fn nearby(game: &Game<'_>) -> String {
        let mut boats = Vec::new();
        if let Some(player) = &game.player {
            let p = player.position;
            for b in &game.boats {
                let q = b.position;
                let distance = (p.x - q.x).hypot(p.z - q.z).hypot(p.y - q.y);
                if distance <= 32.0 && b.id > 0 && b.id <= i32::MAX as u32 {
                    boats.push((distance, b));
                }
            }
        }
        boats.sort_by(|a, b| a.0.total_cmp(&b.0));
        let boats: Vec<_> = boats.into_iter().take(16).map(|(_, b)| json!({
            "id": b.id, "type": b.entity_type(), "pos": [b.position.x, b.position.y, b.position.z],
            "occupied": !b.listed_passengers.is_empty(), "mounted": game.riding == Some(b.id),
        })).collect();
        json!({ "boats": boats }).to_string()
    }

    fn board(game: &mut Game<'_>, id: &str, args: &str) -> std::result::Result<Trip, &'static str> {
        let numbers = args
            .split_whitespace()
            .take(18)
            .map(str::parse::<i32>)
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|_| "invalid")?;
        let Some((&entity, coords)) = numbers.split_first() else {
            return Err("invalid");
        };
        if entity <= 0
            || coords.is_empty()
            || coords.len() % 2 != 0
            || coords.iter().any(|n| n.unsigned_abs() > 29_999_984)
        {
            return Err("invalid");
        }
        let boat = entity as u32;
        let b = game.boats.iter().find(|b| b.id == boat).ok_or("no-boat")?;
        if game.riding.is_some() || !b.listed_passengers.is_empty() {
            return Err("occupied");
        }
        let p = b.position;
        let points: VecDeque<_> = coords
            .chunks_exact(2)
            .map(|pair| [f64::from(pair[0]) + 0.5, f64::from(pair[1]) + 0.5])
            .collect();
        if points
            .iter()
            .any(|[x, z]| (x - p.x).abs() > 20_000.0 || (z - p.z).abs() > 20_000.0)
        {
            return Err("too-far");
        }
        if game.screen != Screen::Playing || game.remote.is_none() || game.remote_shift_down() {
            return Err("unreachable");
        }
        let eye = game.eye_position().ok_or("lost")?;
        let (yaw, pitch) = yaw_pitch(eye, [p.x, p.y + f64::from(b.height()) * 0.5, p.z]);
        game.face_yaw(yaw);
        game.pitch = pitch;
        // The native pick checks reach and occlusion, including other entities.
        let pick = game
            .crosshair_entity(false)
            .filter(|hit| hit.id == entity)
            .ok_or("unreachable")?;
        game.send_interact(&pick, 0, false);
        Ok(Trip {
            request: id.to_owned(),
            boat,
            points,
            boarded: false,
            ticks: 0,
            best: f64::INFINITY,
            stalled: 0,
            leaving: None,
        })
    }

    // Remote boats use last tick's keys, then latch this tick's. Account for
    // the pending turn and paddle before deciding whether to brake on ice.
    fn steer(b: &Boat, dx: f64, dz: f64) -> [bool; 4] {
        // Horizon halves land_friction after applying it to a ridden boat.
        let drag = if b.on_ground {
            (2.0 * f64::from(b.land_friction)).clamp(0.6, 0.99)
        } else {
            0.9
        };
        let [left, right, forward, back] = b.input;
        let spin = f64::from(b.delta_rotation) * drag + f64::from(right as i8 - left as i8);
        let yaw = f64::from(b.yaw) + spin;
        let push = if forward {
            0.04
        } else if back {
            -0.005
        } else if left != right {
            0.005
        } else {
            0.0
        };
        let vx = b.velocity.x * drag - yaw.to_radians().sin() * push;
        let vz = b.velocity.z * drag + yaw.to_radians().cos() * push;
        let speed = vx.hypot(vz);
        let distance = dx.hypot(dz);
        let lead = (0.7 * distance / speed.max(0.001)).min(30.0);
        let bearing = (lead * vx - dx).atan2(dz - lead * vz).to_degrees();
        let angle = (bearing - yaw + 180.0).rem_euclid(360.0) - 180.0;
        let turn = (angle / 3.0).clamp(-6.0, 6.0) - spin * drag;
        let stopping = |push: f64| {
            let mut v = speed * drag + push;
            let mut blocks = speed;
            for _ in 0..240 {
                if v < 0.04 {
                    break;
                }
                blocks += v;
                v = v * drag - 0.005;
            }
            blocks
        };
        let brake = speed > 0.05 && angle.abs() < 45.0 && distance < stopping(-0.005) + 0.95;
        let paddle =
            !brake && angle.abs() < 5.0 && speed < 1.55 && distance > stopping(0.04) + 0.12;
        [turn < -0.45, turn > 0.45, paddle, brake]
    }

    fn tick(game: &mut Game<'_>, trip: &mut Trip) -> Option<&'static str> {
        for key in [KeyA, KeyD, KeyW, KeyS, ShiftLeft] {
            game.keys.release(&key, Source::Mod);
        }
        if game.remote.is_none() || game.player.is_none() {
            return Some("lost");
        }
        trip.ticks += 1;
        if let Some((result, wait)) = &mut trip.leaving {
            *wait += 1;
            if game.riding == Some(trip.boat) {
                if *wait >= 32 {
                    return Some("dismount-failed");
                }
                game.keys.press(ShiftLeft, Source::Mod);
                return None;
            }
            // A stop may have raced the server's boarding acknowledgement.
            if !trip.boarded && *wait < 12 {
                return None;
            }
            return Some(if game.riding.is_none() {
                *result
            } else {
                "lost"
            });
        }
        let Some(b) = game.boats.iter().find(|b| b.id == trip.boat) else {
            return Some("lost");
        };
        if game.riding != Some(trip.boat) {
            if trip.boarded || game.riding.is_some() {
                return Some("lost");
            }
            return (trip.ticks >= 40).then_some("unreachable");
        }
        trip.boarded = true;
        let [x, z] = trip.points[0];
        let (dx, dz) = (x - b.position.x, z - b.position.z);
        let distance = dx.hypot(dz);
        if !game.controls_boat(trip.boat) || b.listed_passengers.len() != 1 {
            trip.leaving = Some(("occupied", 0));
        } else if game.screen != Screen::Playing || trip.ticks >= 1500 {
            trip.leaving = Some(("timeout", 0));
        } else if distance < 1.15 && b.velocity.x.hypot(b.velocity.z) < 0.08 {
            trip.points.pop_front();
            trip.best = f64::INFINITY;
            trip.stalled = 0;
            if trip.points.is_empty() {
                trip.leaving = Some(("arrived", 0));
            }
        } else if trip.stalled >= 120 {
            trip.leaving = Some(("stuck", 0));
        } else {
            if distance + 0.2 < trip.best {
                trip.best = distance;
                trip.stalled = 0;
            }
            trip.stalled += 1;
            for (key, down) in [KeyA, KeyD, KeyW, KeyS].into_iter().zip(steer(b, dx, dz)) {
                if down {
                    game.keys.press(key, Source::Mod);
                }
            }
        }
        None
    }

    let dir = std::path::Path::new("horizon-mod-data/toybox_identity");
    let finish = |id: &str, status: &str| {
        let tmp = dir.join("boat-reply.tmp");
        if fs::write(&tmp, format!("{id} {status}")).is_ok() {
            let _ = fs::rename(tmp, dir.join("boat-reply"));
        }
    };
    TRIP.with_borrow_mut(|active| {
        let claimed = dir.join("boat-claimed");
        if fs::rename(dir.join("boat"), &claimed).is_ok() {
            let line = fs::read_to_string(&claimed).unwrap_or_default();
            let _ = fs::remove_file(&claimed);
            if let Some((id, args)) = line.split_once(' ') {
                match args {
                    "list" => finish(id, &nearby(game)),
                    "stop" => match active {
                        None => finish(id, "stopped"),
                        Some(trip) => {
                            trip.request = id.to_owned();
                            trip.leaving = Some(("stopped", 0));
                        }
                    },
                    _ if active.is_some() => finish(id, "occupied"),
                    _ => match board(game, id, args) {
                        Ok(trip) => *active = Some(trip),
                        Err(error) => finish(id, error),
                    },
                }
            }
        }
        if let Some(trip) = active
            && let Some(status) = tick(game, trip)
        {
            finish(&trip.request, status);
            *active = None;
        }
    });
}
