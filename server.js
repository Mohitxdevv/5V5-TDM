// PROJECT STRIKE - authoritative game server (Node.js + ws). Serves index.html and WebSocket on one port.
const http = require('http'), fs = require('fs'), path = require('path'), express = require('express');
const { WebSocketServer } = require('ws');
const PORT = process.env.PORT || 10000;
const app = express(); app.disable('x-powered-by');
app.get('/health', (q, r) => r.json({ status: 'ok', rooms: rooms.size, uptime: Math.round(process.uptime()) }));
// map model files (flat layout: map-<name>.glb). Only safe names are served.
app.get(/^\/map-([\w-]+)\.glb$/, (q, r) => r.sendFile(path.join(__dirname, 'map-' + q.params[0] + '.glb'), { maxAge: '7d' }, e => e && !r.headersSent && r.sendStatus(404)));
app.get(/^\/(soldier|soldier-hd)\.glb$/, (q, r) => r.sendFile(path.join(__dirname, q.params[0] + '.glb'), { maxAge: '7d' }, e => e && !r.headersSent && r.sendStatus(404)));
app.get('/crate.glb', (q, r) => r.sendFile(path.join(__dirname, 'crate.glb'), { maxAge: '7d' }, e => e && !r.headersSent && r.sendStatus(404)));
app.get(/^\/map-([\w-]+)\.jpg$/, (q, r) => r.sendFile(path.join(__dirname, 'map-' + q.params[0] + '.jpg'), { maxAge: '7d' }, e => e && !r.headersSent && r.sendStatus(404)));
app.get('/info', (q, r) => r.json({ map: MAP.name, glb: MAP.glb, thumb: MAP.glb ? MAP.glb.replace('.glb', '.jpg') : null, credit: MAP.credit, bounds: MAP.bounds })); // lobby preview data
app.get(['/', '/index.html'], (q, r) => r.sendFile(path.join(__dirname, 'index.html')));
const srv = http.createServer(app);
const wss = new WebSocketServer({ server: srv, maxPayload: 2048 }); // same port/domain as the website

// ---- MAP: loaded from map-<name>.json. Choose with env MAP (default lowpoly-tdm). MAP=desert-strike restores the original map.
// boxes: [centerX, centerZ, width, depth, topY, type, bottomY(optional)]
const MAPNAME = /^[\w-]+$/.test(process.env.MAP || '') ? process.env.MAP : 'lowpoly-tdm';
const MAPDEF = JSON.parse(fs.readFileSync(path.join(__dirname, 'map-' + MAPNAME + '.json'), 'utf8'));
const MAP = { name: MAPDEF.name, glb: MAPDEF.glb, bounds: MAPDEF.bounds, boxes: MAPDEF.boxes, credit: MAPDEF.credit || '' }; // sent to clients
const BB = MAPDEF.bounds, STEP = .5;
const BOX = MAPDEF.boxes.map(([x,z,w,d,h,t,y0 = 0]) => ({ mn: [x-w/2,y0,z-d/2], mx: [x+w/2,h,z+d/2] }));
// 2D spatial grid so shots/bots only test boxes near the ray
const GC = 4, GW = Math.ceil((BB.maxx - BB.minx) / GC) + 2, GH = Math.ceil((BB.maxz - BB.minz) / GC) + 2;
const cxi = x => Math.max(0, Math.min(GW-1, Math.floor((x - BB.minx) / GC) + 1)), czi = z => Math.max(0, Math.min(GH-1, Math.floor((z - BB.minz) / GC) + 1));
const GRID = Array.from({ length: GW * GH }, () => []);
BOX.forEach((b, i) => { for (let x = cxi(b.mn[0]); x <= cxi(b.mx[0]); x++) for (let z = czi(b.mn[2]); z <= czi(b.mx[2]); z++) GRID[z*GW+x].push(i); });
const seen = new Uint32Array(BOX.length); let stamp = 0;
function wallT(o, d, maxT) { // distance to the nearest wall along ray (2D grid walk), or maxT
  let best = maxT, ix = cxi(o[0]), iz = czi(o[2]); const st = ++stamp;
  const sx = d[0] > 0 ? 1 : -1, sz = d[2] > 0 ? 1 : -1, ax = Math.abs(d[0]), az = Math.abs(d[2]);
  const tdx = ax < 1e-9 ? 1e9 : GC / ax, tdz = az < 1e-9 ? 1e9 : GC / az;
  let tmx = ax < 1e-9 ? 1e9 : (BB.minx + (ix - 1 + (sx > 0 ? 1 : 0)) * GC - o[0]) / d[0], tmz = az < 1e-9 ? 1e9 : (BB.minz + (iz - 1 + (sz > 0 ? 1 : 0)) * GC - o[2]) / d[2];
  for (;;) {
    for (const i of GRID[iz*GW+ix]) { if (seen[i] === st) continue; seen[i] = st; const b = BOX[i], t = rayBox(o, d, b.mn, b.mx); if (t !== null && t < best) best = t; }
    const tn = Math.min(tmx, tmz); if (tn >= best) break;
    if (tmx < tmz) { ix += sx; tmx += tdx; } else { iz += sz; tmz += tdz; }
    if (ix < 0 || ix >= GW || iz < 0 || iz >= GH) break;
  }
  return best;
}
function nearBoxes(x, z) { const out = [], st = ++stamp, cx = cxi(x), cz = czi(z);
  for (let i = -1; i <= 1; i++) for (let k = -1; k <= 1; k++) { const a = GRID[Math.max(0, Math.min(GH-1, cz+k))*GW + Math.max(0, Math.min(GW-1, cx+i))]; for (const j of a) if (seen[j] !== st) { seen[j] = st; out.push(BOX[j]); } }
  return out; }
function insideSolid(x, y, z) { // is a player body inside solid geometry? (same step rules as the client)
  for (const b of nearBoxes(x, z)) if (x > b.mn[0]+.15 && x < b.mx[0]-.15 && z > b.mn[2]+.15 && z < b.mx[2]-.15 && y < b.mx[1]-STEP && y+1.75 > b.mn[1]+.1) return true;
  return false;
}

const W = { // d=damage r=ms between shots p=pellets s=spread m=mag rl=reload ms g=max range
  ar:{d:22,r:100,p:1,s:.015,m:30,rl:2000,g:120}, smg:{d:14,r:65,p:1,s:.03,m:35,rl:1700,g:80},
  sniper:{d:100,r:1200,p:1,s:.001,m:5,rl:2800,g:200}, shotgun:{d:11,r:850,p:8,s:.08,m:6,rl:2500,g:30},
  pistol:{d:26,r:260,p:1,s:.01,m:12,rl:1300,g:90} };
const TARGET = 30, DURATION = 600000, MAXP = 10;

const rooms = new Map(), byTok = new Map(); let uid = 1;
const rnd = n => Math.random() * n;
const send = (ws, o) => ws && ws.readyState === 1 && ws.send(JSON.stringify(o));
const bc = (rm, o) => rm.pl.forEach(p => send(p.ws, o));
const newCode = () => { let c; do c = [...Array(5)].map(() => 'ABCDEFGHJKMNPQRSTUVWXYZ'[rnd(23)|0]).join(''); while (rooms.has(c)); return c; };

function rayBox(o, d, mn, mx) {
  let t0 = 0, t1 = 1e9;
  for (let i = 0; i < 3; i++) {
    if (Math.abs(d[i]) < 1e-9) { if (o[i] < mn[i] || o[i] > mx[i]) return null; }
    else { let a = (mn[i]-o[i])/d[i], b = (mx[i]-o[i])/d[i]; if (a > b) [a,b] = [b,a]; t0 = Math.max(t0,a); t1 = Math.min(t1,b); if (t0 > t1) return null; }
  }
  return t0;
}

// ---- BOTS (server-simulated, always labelled [BOT]; used for solo mode and for filling empty slots in friend rooms)
const BN = ['Vikram','Arjun','Rohan','Kabir','Aarav','Rudra','Ishaan','Veer','Dev','Karan'], BW = ['ar','ar','smg','pistol','shotgun'];
function removeBots(rm) { [...rm.pl.values()].filter(q => q.bot).forEach(q => rm.pl.delete(q.id)); }
function addBots(rm) {
  removeBots(rm); const cnt = { red:0, blue:0 }; rm.pl.forEach(q => cnt[q.team]++);
  for (const team of ['red','blue']) for (let i = cnt[team]; i < 5; i++) {
    const id = uid++;
    rm.pl.set(id, { id, ws:null, bot:true, name:'[BOT] ' + BN[id % BN.length], team, k:0, d:0, alive:false, hp:0, x:0, y:0, z:0, yaw:0, pitch:0,
      lastShot:0, lastM:0, ammo:{}, reloadUntil:0, rw:'', bw:BW[id % BW.length], wx:0, wz:0, wt:0, seen:0, px:0, pz:0, pt:0, strafe:1, sw:0 });
  }
}
function solveS(x, z) { // bots walk at ground level: anything taller than a step and lower than head height blocks
  for (const b of nearBoxes(x, z)) {
    if (b.mx[1] <= STEP || b.mn[1] >= 1.75) continue;
    const x0 = b.mn[0]-.4, x1 = b.mx[0]+.4, z0 = b.mn[2]-.4, z1 = b.mx[2]+.4;
    if (x > x0 && x < x1 && z > z0 && z < z1) {
      const dx = Math.min(x-x0, x1-x), dz = Math.min(z-z0, z1-z);
      if (dx < dz) x += x < (b.mn[0]+b.mx[0])/2 ? -dx : dx; else z += z < (b.mn[2]+b.mx[2])/2 ? -dz : dz;
    }
  }
  return [x, z];
}
function pickWaypoint(p) { // prefer a visible navigation point that leads toward the enemy side
  const eye = [p.x, .9, p.z], dirZ = p.team === 'red' ? 1 : -1;
  if (!MAPDEF.nav) { p.wx = rnd(70) - 35; p.wz = dirZ * (rnd(45) - 8); return; }
  let best = null, bs = -1e9;
  for (let k = 0; k < 8; k++) {
    const n = MAPDEF.nav[(Math.random() * MAPDEF.nav.length) | 0], dx = n[0]-p.x, dz = n[1]-p.z, d = Math.hypot(dx, dz);
    if (d < 3 || d > 28 || wallT(eye, [dx/d, 0, dz/d], d) < d) continue;
    const sc = dz * dirZ * .6 + rnd(10); if (sc > bs) { bs = sc; best = n; }
  }
  if (!best) best = MAPDEF.nav[(Math.random() * MAPDEF.nav.length) | 0];
  p.wx = best[0]; p.wz = best[1];
}
function botTick(rm, p, dt) {
  if (!p.alive) return; const now = Date.now(), eye = [p.x, p.y + 1.6, p.z];
  let tgt = null, tv = null, td = 1e9;
  for (const q of rm.pl.values()) {
    if (q.team === p.team || !q.alive) continue;
    const dx = q.x-p.x, dy = q.y+1.2-eye[1], dz = q.z-p.z, dist = Math.hypot(dx, dy, dz);
    if (dist > 60 || dist >= td) continue;
    const dir = [dx/dist, dy/dist, dz/dist];
    if (wallT(eye, dir, dist) >= dist) { tgt = q; td = dist; tv = [dx, dy, dz, dist]; }
  }
  let mx = 0, mz = 0;
  const turn = ty => { let d = ty - p.yaw; d = Math.atan2(Math.sin(d), Math.cos(d)); p.yaw += d * Math.min(1, dt * 8); };
  if (tgt) {
    p.seen += dt; const [dx, dy, dz, dist] = tv; turn(Math.atan2(-dx, -dz)); p.pitch = Math.asin(dy / dist);
    const ideal = p.bw === 'shotgun' ? 8 : p.bw === 'pistol' ? 15 : 22;
    if (now > p.sw) { p.sw = now + 800 + rnd(1200); p.strafe = Math.random() < .5 ? 1 : -1; }
    const adv = dist > ideal ? 1 : dist < ideal * .5 ? -.6 : 0, f = [-Math.sin(p.yaw), -Math.cos(p.yaw)], r = [Math.cos(p.yaw), -Math.sin(p.yaw)];
    mx = f[0]*adv + r[0]*p.strafe*.7; mz = f[1]*adv + r[1]*p.strafe*.7;
    if (p.seen > .5) {
      if (p.ammo[p.bw] <= 0) reloadW(rm, p, p.bw);
      else if (Math.random() < .5) { const e = .045 + dist * .0016, j = () => (Math.random() - .5) * 2 * e;
        shoot(rm, p, { w:p.bw, d:[dx/dist + j(), dy/dist + j(), dz/dist + j()] }); }
    }
  } else {
    p.seen = 0; if (p.ammo[p.bw] < W[p.bw].m * .4) reloadW(rm, p, p.bw);
    if (!p.wt || now > p.wt || Math.hypot(p.wx-p.x, p.wz-p.z) < 2) { pickWaypoint(p); p.wt = now + 5000 + rnd(3000); }
    const dx = p.wx-p.x, dz = p.wz-p.z, l = Math.hypot(dx, dz) || 1; turn(Math.atan2(-dx, -dz)); mx = dx/l; mz = dz/l;
  }
  if (now > p.pt) { if (!tgt && Math.hypot(p.x-p.px, p.z-p.pz) < .4) p.wt = 0; p.px = p.x; p.pz = p.z; p.pt = now + 1000; }
  const [nx, nz] = solveS(p.x + mx * 4 * dt, p.z + mz * 4 * dt); p.x = Math.max(BB.minx + .5, Math.min(BB.maxx - .5, nx)); p.z = Math.max(BB.minz + .5, Math.min(BB.maxz - .5, nz));
}
function reloadW(rm, p, w) {
  if (!W[w] || !p.alive || Date.now() < p.reloadUntil || p.ammo[w] >= W[w].m) return;
  p.rw = w; p.reloadUntil = Date.now() + W[w].rl;
  setTimeout(() => { if (p.alive && rm.pl.has(p.id)) { p.ammo[w] = W[w].m; send(p.ws, { t:'ammo', w, a:p.ammo[w] }); } }, W[w].rl);
}

function lobby(rm) {
  bc(rm, { t:'lobby', code:rm.code, bots:!!rm.bots, host:rm.host, state:rm.state, pub:rm.pub,
    auto: rm.autoAt ? Math.max(0, rm.autoAt - Date.now()) : 0,
    players:[...rm.pl.values()].map(p => ({ id:p.id, name:p.name, team:p.team, off:!!p.off })) });
}
function pickSpawn(rm, p) { // safe predefined point: not next to a teammate, as far from living enemies as possible
  let best = null, bs = -1;
  for (const s of MAPDEF.spawns[p.team]) {
    let ok = true, md = 1e9;
    for (const q of rm.pl.values()) { if (q === p || !q.alive) continue; const d = Math.hypot(q.x - s[0], q.z - s[1]); if (q.team === p.team) { if (d < 1.6) ok = false; } else md = Math.min(md, d); }
    const sc = (ok ? 1000 : 0) + Math.min(md, 60) + rnd(4); if (sc > bs) { bs = sc; best = s; }
  }
  return best;
}
function spawn(rm, p) {
  const sp = pickSpawn(rm, p); p.x = sp[0]; p.z = sp[1]; p.y = 0; p.hp = 100; p.alive = true; p.lastM = Date.now(); p.yaw = Math.atan2(p.x, p.z); p.pitch = 0; // face the middle of the map
  p.ammo = {}; for (const k in W) p.ammo[k] = W[k].m; p.reloadUntil = 0; p.rw = '';
  send(p.ws, { t:'spawn', x:p.x, y:0, z:p.z, yaw:p.yaw });
}
function startMatch(rm) {
  if (rm.state !== 'play') {
    if (rm.bots) addBots(rm); clearCrates(rm);
    rm.state = 'play'; rm.sc = { red:0, blue:0 }; rm.endAt = Date.now() + DURATION; rm.autoAt = 0;
    rm.pl.forEach(p => { p.k = 0; p.d = 0; });
    bc(rm, { t:'start' }); rm.pl.forEach(p => spawn(rm, p)); lobby(rm);
  }
}
function endMatch(rm) {
  if (rm.state !== 'play') return;
  rm.state = 'end'; clearCrates(rm);
  const win = rm.sc.red === rm.sc.blue ? 'draw' : rm.sc.red > rm.sc.blue ? 'red' : 'blue';
  const board = [...rm.pl.values()].map(p => ({ name:p.name, team:p.team, k:p.k, d:p.d, id:p.id })).sort((a,b) => b.k - a.k || a.d - b.d);
  bc(rm, { t:'end', win, sc:rm.sc, mvp: board[0] ? board[0].name : '-', board });
  setTimeout(() => { if (rooms.has(rm.code)) { rm.state = 'lobby'; rm.autoAt = 0; removeBots(rm); lobby(rm); maybeAuto(rm); } }, 12000);
}
function maybeAuto(rm) { // public rooms auto-start 10s after 2+ players are present
  if (rm.pub && rm.state === 'lobby' && rm.pl.size >= 2 && !rm.autoAt) {
    rm.autoAt = Date.now() + 10000;
    setTimeout(() => { rm.autoAt = 0; if (rooms.has(rm.code) && rm.pl.size >= 2) startMatch(rm); else if (rooms.has(rm.code)) lobby(rm); }, 10000);
  }
}
// ---- DEATH CRATES: visual marker at an elimination. Server owns the list; clients also expire locally from the remaining time.
const CRATE_TTL = 12000, CRATE_MAX = 12;
function groundY(x, y, z) { // surface under the victim (so a crate never floats if they died mid-jump)
  let g = 0; for (const b of nearBoxes(x, z)) if (x > b.mn[0] && x < b.mx[0] && z > b.mn[2] && z < b.mx[2] && b.mx[1] <= y + .5 && b.mx[1] > g) g = b.mx[1];
  return g;
}
function addCrate(rm, v) {
  if (!rm.crates) rm.crates = new Map();
  const id = v.id + ':' + v.d; if (rm.crates.has(id)) return null; // one crate per death, ever
  if (rm.crates.size >= CRATE_MAX) { const [oid, oc] = rm.crates.entries().next().value; clearTimeout(oc.timer); rm.crates.delete(oid); bc(rm, { t:'cdel', i:oid }); }
  const c = { i:id, x:+v.x.toFixed(2), y:+groundY(v.x, v.y, v.z).toFixed(2), z:+v.z.toFixed(2), exp:Date.now() + CRATE_TTL };
  c.timer = setTimeout(() => rm.crates.delete(id), CRATE_TTL); rm.crates.set(id, c);
  return { i:c.i, x:c.x, y:c.y, z:c.z, t:CRATE_TTL };
}
function clearCrates(rm) { if (rm.crates) { rm.crates.forEach(c => clearTimeout(c.timer)); rm.crates.clear(); } }
function sendCrates(ws, rm) { // late joiner / reconnecting player gets the crates that are still alive
  if (!rm.crates || !rm.crates.size) return; const now = Date.now();
  send(ws, { t:'crates', list:[...rm.crates.values()].filter(c => c.exp - now > 500).map(c => ({ i:c.i, x:c.x, y:c.y, z:c.z, t:c.exp - now })) });
}
function hurt(rm, a, v, dmg, head) {
  if (!v.alive) return; // an already-eliminated player can't be eliminated again (no double score / second crate)
  v.hp -= dmg; send(a.ws, { t:'hit', head }); send(v.ws, { t:'dmg' });
  if (v.hp <= 0) {
    v.hp = 0; v.alive = false; v.d++; a.k++; rm.sc[a.team]++;
    bc(rm, { t:'kill', k:a.name, kt:a.team, kid:a.id, v:v.name, vt:v.team, vid:v.id, w:a.curW, hs:head, c:addCrate(rm, v) });
    setTimeout(() => { if (rm.pl.has(v.id) && rm.state === 'play' && !v.off) spawn(rm, v); }, 3000);
    if (rm.sc[a.team] >= TARGET) endMatch(rm);
  }
}
function drop(rm, p) { // permanently remove a player (left, or reconnect grace expired)
  clearTimeout(p.dc); byTok.delete(p.token); rm.pl.delete(p.id);
  const n = [...rm.pl.values()].filter(q => !q.bot);
  if (!n.length) { clearCrates(rm); rooms.delete(rm.code); return; }
  if (rm.host === p.id) rm.host = (n.find(q => !q.off) || n[0]).id;
  lobby(rm);
}
function shoot(rm, p, m) {
  const w = W[m.w], now = Date.now();
  if (!w || !p.alive || rm.state !== 'play' || now - p.lastShot < w.r * .85 || p.ammo[m.w] <= 0) return;
  if (now < p.reloadUntil && p.rw === m.w) return;
  let d = m.d; if (!Array.isArray(d) || d.length !== 3 || d.some(v => typeof v !== 'number' || !isFinite(v))) return;
  const l = Math.hypot(...d) || 1; d = d.map(v => v / l);
  p.lastShot = now; p.ammo[m.w]--; p.curW = m.w;
  const o = [p.x, p.y + 1.6, p.z], ends = [];
  for (let i = 0; i < w.p; i++) {
    let dir = d.map(v => v + (Math.random() - .5) * 2 * w.s); const L = Math.hypot(...dir); dir = dir.map(v => v / L);
    const tw = wallT(o, dir, w.g);
    let best = null, bt = tw;
    for (const q of rm.pl.values()) {
      if (q === p || !q.alive || q.team === p.team) continue;
      const t = rayBox(o, dir, [q.x-.4, q.y, q.z-.4], [q.x+.4, q.y+1.8, q.z+.4]);
      if (t !== null && t < bt) { bt = t; best = q; }
    }
    ends.push(o.map((v, k) => +(v + dir[k] * bt).toFixed(2)));
    if (best) { const head = o[1] + dir[1] * bt > best.y + 1.45; hurt(rm, p, best, w.d * (head ? 2 : 1), head); }
  }
  bc(rm, { t:'shot', id:p.id, o:o.map(v => +v.toFixed(2)), e:ends });
}

wss.on('connection', ws => {
  ws.isAlive = true; ws.on('pong', () => ws.isAlive = true);
  let rm = null, p = null;
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'resume' && !p) { // reconnect after a dropped connection (e.g. phone switched apps / network)
      const q = byTok.get(String(m.token || ''));
      if (!q) return send(ws, { t:'err', m:'Session expired. Please rejoin the room.' });
      clearTimeout(q.dc); if (q.ws && q.ws !== ws) { try { q.ws.close(); } catch {} }
      q.ws = ws; q.off = false; p = q; rm = q.rm;
      send(ws, { t:'joined', id:p.id, code:rm.code, map:MAP, token:p.token }); lobby(rm);
      if (rm.state === 'play') { send(ws, { t:'start', resumed:true }); spawn(rm, p); sendCrates(ws, rm); }
      return;
    }
    if (m.t === 'join' && !rm) {
      const name = String(m.name || 'Player').replace(/[<>&"']/g, '').slice(0, 14) || 'Player';
      if (m.mode === 'join') { rm = rooms.get(String(m.code || '').toUpperCase()); if (!rm) return send(ws, { t:'err', m:'Room not found. Check the code and try again.' }); }
      else if (m.mode === 'pub') { rm = [...rooms.values()].find(r => r.pub && r.pl.size < MAXP && r.state !== 'end'); }
      if (!rm) { const code = newCode(); rm = { code, pub: m.mode === 'pub', pl: new Map(), crates: new Map(), state:'lobby', sc:{red:0,blue:0}, autoAt:0, host:0 }; rooms.set(code, rm); }
      if (rm.pl.size >= MAXP) { const bt = [...rm.pl.values()].find(q => q.bot); if (bt) rm.pl.delete(bt.id); }
      if (rm.pl.size >= MAXP) { rm = null; return send(ws, { t:'err', m:'Room is full (5v5).' }); }
      const cnt = { red:0, blue:0 }; rm.pl.forEach(q => cnt[q.team]++);
      p = { id: uid++, ws, name, team: cnt.red <= cnt.blue ? 'red' : 'blue', k:0, d:0, alive:false, hp:0, x:0, y:0, z:0, lastShot:0, lastM:0, ammo:{}, reloadUntil:0, rw:'' };
      let tok = String(m.token || '').replace(/[^\w-]/g, '').slice(0, 64);
      if (tok.length < 8 || byTok.has(tok)) tok = Math.random().toString(36).slice(2) + Date.now().toString(36);
      p.token = tok; p.rm = rm; byTok.set(tok, p);
      rm.pl.set(p.id, p); if (!rm.host || !rm.pl.has(rm.host)) rm.host = p.id;
      send(ws, { t:'joined', id:p.id, code:rm.code, map:MAP, token:p.token });
      lobby(rm); maybeAuto(rm);
      if (m.mode === 'solo') { rm.bots = true; startMatch(rm); return; }
      if (rm.state === 'play') { send(ws, { t:'start' }); spawn(rm, p); sendCrates(ws, rm); }
      return;
    }
    if (!rm || !p) return;
    if (m.t === 'leave') { drop(rm, p); rm = null; p = null; return; }
    if (m.t === 'start' && p.id === rm.host && rm.state === 'lobby') startMatch(rm);
    else if (m.t === 'bots' && p.id === rm.host && rm.state === 'lobby') { rm.bots = !!m.on; lobby(rm); }
    else if (m.t === 'm' && p.alive && rm.state === 'play') { // movement with speed validation
      const dt = Math.max(.01, (Date.now() - p.lastM) / 1000);
      if ([m.x, m.y, m.z].some(v => typeof v !== 'number' || !isFinite(v))) return;
      const dist = Math.hypot(m.x - p.x, m.z - p.z);
      const bad = dist > 9 * dt + .9 || m.x < BB.minx || m.x > BB.maxx || m.z < BB.minz || m.z > BB.maxz || m.y < -.3 || m.y > 25 || insideSolid(m.x, m.y, m.z)
        || (dist > 1 && wallT([p.x, p.y + .9, p.z], [(m.x - p.x) / dist, 0, (m.z - p.z) / dist], dist) < dist - .1); // no walking into / through walls
      if (bad) return send(ws, { t:'corr', x:p.x, y:p.y, z:p.z });
      p.x = m.x; p.y = m.y; p.z = m.z; p.yaw = +m.yaw || 0; p.pitch = +m.pitch || 0; p.lastM = Date.now();
    }
    else if (m.t === 'shoot') shoot(rm, p, m);
    else if (m.t === 'reload') reloadW(rm, p, m.w);
  });
  ws.on('close', () => { // keep the slot for 20s so the player can reconnect
    if (!p || p.ws !== ws) return;
    p.ws = null; p.off = true; p.alive = false; lobby(rm);
    p.dc = setTimeout(() => { if (p.off) drop(rm, p); }, 20000);
  });
});
setInterval(() => wss.clients.forEach(c => { if (c.isAlive === false) return c.terminate(); c.isAlive = false; c.ping(); }), 25000); // heartbeat

setInterval(() => rooms.forEach(rm => { // 20Hz state broadcast
  if (rm.state !== 'play') return;
  const tl = rm.endAt - Date.now(); if (tl <= 0) return endMatch(rm);
  rm.pl.forEach(q => q.bot && botTick(rm, q, .05));
  bc(rm, { t:'s', tl, sc:rm.sc, p:[...rm.pl.values()].map(q => [q.id, +q.x.toFixed(2), +q.y.toFixed(2), +q.z.toFixed(2), +(q.yaw||0).toFixed(2), +(q.pitch||0).toFixed(2), q.hp, q.k, q.d, q.alive ? 1 : 0]) });
}), 50);

srv.listen(PORT, '0.0.0.0', () => console.log('PROJECT STRIKE listening on port ' + PORT + ' | map: ' + MAP.name + ' (' + BOX.length + ' collision boxes)'));
