// lucidvine-armor v2 — Season 3 (s3.0.1) controller for the Payday December Cup.
// Draft: artillery + MBT + scout + drone (12/12 pts).
// Ideas: drone spots (36 tiles) for long-range artillery; artillery shells campers from
// 25-50 tiles (outranges missile 40); MBT brawls with focus fire; scout caps; squad
// moves as a group to ONE objective; stuck detection with reverse-out; lead shots.

const FP = 65536;
const FULL = 4096;

let rules, map, side, spawn;
let mem = {};          // contact id -> {x,y,heading,speed,kind,hpFrac,seen}
let stuck = {};        // unit id -> {ticks, dir}
let resupplying = {};

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) {
  return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1);
}
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function passable(x, y) {
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return (rules.terrainSpeed[map.terrain[ty * map.width + tx]] ?? 0) > 0;
}
function steerTo(u, gx, gy, speedFrac) {
  const spec = rules.units[u.kind];
  // stuck handling: keep reversing + turning one way for a while
  const st = stuck[u.id];
  if (st && st.ticks > 0) {
    st.ticks--;
    return { steer: st.dir * FP, throttle: -FP };
  }
  if (u.blocked) {
    const s = stuck[u.id] || { ticks: 0, dir: (u.id % 2 === 0 ? 1 : -1) };
    s.ticks = (s.ticks || 0) + 1;
    if (s.ticks > 8) { s.ticks = 18; stuck[u.id] = s; return { steer: s.dir * FP, throttle: -FP }; }
    stuck[u.id] = s;
  } else if (st) { delete stuck[u.id]; }
  let want = angleTo(u.x, u.y, gx, gy);
  const offsets = [0, 256, -256, 512, -512, 1024, -1024, 1536, -1536];
  let found = false;
  for (const probe of [3, 1.5]) {
    for (const off of offsets) {
      const a = (want + off) & (FULL - 1);
      const rad = (a / FULL) * 2 * Math.PI;
      if (passable(u.x + Math.cos(rad) * FP * probe, u.y + Math.sin(rad) * FP * probe)) { want = a; found = true; break; }
    }
    if (found) break;
  }
  if (!found) return { steer: FP, throttle: -FP };
  const d = angDiff(u.heading, want);
  const steer = Math.max(-FP, Math.min(FP, Math.round((d / Math.max(1, spec.turnRate)) * FP)));
  const throttle = Math.abs(d) > 512 ? Math.round(FP * 0.25) : Math.round(FP * speedFrac);
  return { steer, throttle };
}
function laneBlocked(u, tx, ty, mine) {
  for (const f of mine) {
    if (f.id === u.id || !f.alive || f.kind === "drone") continue;
    const ax = u.x, ay = u.y, bx = tx, by = ty;
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    if (len2 === 0) continue;
    let t = ((f.x - ax) * dx + (f.y - ay) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    const px = ax + t * dx, py = ay + t * dy;
    if (dist(f.x, f.y, px, py) < FP * 1.2) return true;
  }
  return false;
}
// one squad-wide objective: best weight/distance from the squad centroid
function squadObjective(objectives, cx, cy) {
  let best = null, score = -1;
  for (const o of objectives || []) {
    if (o.owner === side && o.state === "held") continue;
    const s = o.weight / (1 + dist(cx, cy, o.x, o.y) / FP);
    if (s > score) { score = s; best = o; }
  }
  return best;
}
const KIND_VALUE = { drone: 6, missile: 5, artillery: 4, mbt: 4, apc: 3.5, engineer: 3, scout: 2 };

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["drone", "drone", "missile", "missile"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },

  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    mem = {}; stuck = {}; resupplying = {};
    const s = h.map.spawns[side];
    spawn = [s[0] * FP + FP / 2, s[1] * FP + FP / 2];
  },

  tick(o) {
    const units = [];
    const now = o.tick;

    for (const c of o.contacts) {
      mem[c.id] = { x: c.x, y: c.y, heading: c.heading, speed: c.speed, kind: c.kind, hpFrac: c.hpFrac, seen: now };
    }
    for (const id of Object.keys(mem)) if (now - mem[id].seen > 400) delete mem[id];

    // squad centroid (alive ground units)
    let cx = 0, cy = 0, n = 0;
    for (const u of o.units) if (u.alive && u.kind !== "drone") { cx += u.x; cy += u.y; n++; }
    if (n) { cx /= n; cy /= n; }
    const squadObj = squadObjective(o.objectives, cx || spawn[0], cy || spawn[1]);

    // focus target: high-value kind, hurt, close — from live contacts only
    let focus = null, focusScore = -1;
    for (const c of o.contacts) {
      const d = dist(cx, cy, c.x, c.y);
      const s = (KIND_VALUE[c.kind] || 2) * (2 - c.hpFrac / 65536) / (1 + d / (FP * 30));
      if (s > focusScore) { focusScore = s; focus = c; }
    }

    function leadDirect(c, shooter) {
      const gun = rules.units[shooter.kind].gun;
      if (!gun || gun.mode !== "direct" || !gun.shellSpeed) return [c.x, c.y];
      const d = dist(shooter.x, shooter.y, c.x, c.y);
      const flight = d / gun.shellSpeed;
      const rad = (c.heading / FULL) * 2 * Math.PI;
      return [Math.round(c.x + Math.cos(rad) * (c.speed || 0) * flight),
              Math.round(c.y + Math.sin(rad) * (c.speed || 0) * flight)];
    }
    function leadIndirect(c, shooter) {
      // shell lands after 40 ticks + 1 tick per tile of range
      const d = dist(shooter.x, shooter.y, c.x, c.y);
      const flight = 40 + d / FP;
      const rad = (c.heading / FULL) * 2 * Math.PI;
      return [Math.round(c.x + Math.cos(rad) * (c.speed || 0) * flight),
              Math.round(c.y + Math.sin(rad) * (c.speed || 0) * flight)];
    }

    for (const u of o.units) {
      if (!u.alive) continue;
      const spec = rules.units[u.kind];
      const order = { id: u.id };

      // dodge incoming artillery
      let flee = null;
      for (const inc of o.incoming || []) {
        if (dist(u.x, u.y, inc.x, inc.y) < FP * 4) { flee = inc; break; }
      }
      if (flee && o.canMove && u.kind !== "drone") {
        const away = angleTo(flee.x, flee.y, u.x, u.y);
        const rad = (away / FULL) * 2 * Math.PI;
        const mv = steerTo(u, u.x + Math.cos(rad) * FP * 6, u.y + Math.sin(rad) * FP * 6, 1);
        order.steer = mv.steer; order.throttle = mv.throttle;
        units.push(order);
        continue;
      }

      let near = null, nearD = Infinity;
      for (const c of o.contacts) {
        const d = dist(u.x, u.y, c.x, c.y);
        if (d < nearD) { nearD = d; near = c; }
      }

      if (u.kind === "drone") {
        // spotter: drone #0 shadows the nearest enemy at 30 tiles, drone #1 covers the objective
        const droneIdx = o.units.filter(v => v.alive && v.kind === "drone" && v.id < u.id).length;
        let gx, gy;
        if (droneIdx === 0 && near) {
          const a = angleTo(near.x, near.y, u.x, u.y);
          const rad = (a / FULL) * 2 * Math.PI;
          gx = near.x + Math.cos(rad) * FP * 30;
          gy = near.y + Math.sin(rad) * FP * 30;
        } else if (squadObj) { gx = squadObj.x; gy = squadObj.y; }
        else if (near) {
          const a = angleTo(near.x, near.y, u.x, u.y);
          const rad = (a / FULL) * 2 * Math.PI;
          gx = near.x + Math.cos(rad) * FP * 30;
          gy = near.y + Math.sin(rad) * FP * 30;
        } else { gx = spawn[0]; gy = spawn[1]; }
        if (o.canMove) {
          const mv = steerTo(u, gx, gy, 1);
          order.steer = mv.steer; order.throttle = mv.throttle;
        }
        units.push(order);
        continue;
      }

      if (u.kind === "missile") {
        // resupply when out of rounds (6 per carrier)
        if (u.ammo === 0) resupplying[u.id] = true;
        if (resupplying[u.id]) {
          if (u.ammo >= 5) delete resupplying[u.id];
          else {
            if (dist(u.x, u.y, spawn[0], spawn[1]) > FP * 2 && o.canMove) {
              const mv = steerTo(u, spawn[0], spawn[1], 1);
              order.steer = mv.steer; order.throttle = mv.throttle;
            }
            units.push(order);
            continue;
          }
        }
        const tgt = focus || near;
        if (tgt) {
          const d = dist(u.x, u.y, tgt.x, tgt.y);
          const minR = spec.gun.minRange, maxR = spec.gun.maxRange;
          // keep the 25-38 tile band: close in if too far, kite if too close
          if (o.canMove) {
            if (d > maxR * 0.95) {
              const mv = steerTo(u, tgt.x, tgt.y, 1);
              order.steer = mv.steer; order.throttle = mv.throttle;
            } else if (d < FP * 16) {
              const a = angleTo(tgt.x, tgt.y, u.x, u.y);
              const rad = (a / FULL) * 2 * Math.PI;
              const mv = steerTo(u, u.x + Math.cos(rad) * FP * 8, u.y + Math.sin(rad) * FP * 8, 1);
              order.steer = mv.steer; order.throttle = mv.throttle;
            }
          }
          // lock must be fed EVERY tick, including the firing tick;
          // lockTarget is set while TRACKING -- fire only once lockTicks reaches the required count
          order.target = tgt.id;
          const needLock = (rules.units.missile.gun.lockTicks || 50);
          if (u.lockTarget === tgt.id && u.lockTicks >= needLock && u.reload === 0 && d >= minR && d <= maxR) {
            order.fire = true;
          }
        } else if (squadObj && o.canMove) {
          // no target: sit on the objective and wait for the drones to spot
          const mv = steerTo(u, squadObj.x, squadObj.y, 0.8);
          order.steer = mv.steer; order.throttle = mv.throttle;
        }
        units.push(order);
        continue;
      }

      // fallback
      if (squadObj && o.canMove) {
        const mv = steerTo(u, squadObj.x, squadObj.y, 1);
        order.steer = mv.steer; order.throttle = mv.throttle;
      }
      if (near && u.reload === 0 && spec.gun && spec.gun.mode === "direct" && nearD <= spec.gun.maxRange) {
        order.aimAt = [near.x, near.y];
        order.fire = true;
      }
      units.push(order);
    }
    return { units };
  },
};
