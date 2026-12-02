// インターネット物理モデルの機械を SolidCraft で組み立てるコマンド列を生成する。
// 単位 mm、Z 上、X が流れの向き。node cad/gen-machine.mjs <出力フォルダ>
// 出力: stage-*.json（SolidCraft の batch に渡す）と src/layout.json（シミュレーター用の寸法）
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const OUT = process.argv[2] || 'cad/out';
mkdirSync(OUT, { recursive: true });

// ---------- 寸法 ----------
const BALL = 25;                  // ボール直径
const RAIL = { iw: 28, t: 3, wh: 16 }; // レール内幅・板厚・壁の高さ（床上）
const SLOPE_IN = 2.5;             // 入力レールの傾き（度）
const SLOPE_BR = 3.0;             // 分岐レールの傾き（度）
const deg = Math.PI / 180;

// 階段式リフト
const LIFT = {
  x0: 1300, z0: 200,              // 入口（レール終端）の位置と床の高さ
  tp: 24, pitch: 25,              // 板の厚さ・ピッチ（すき間 1）
  rise: 20,                       // 1 枚ごとの上がり
  beta: 8,                        // 板の上面の傾き（度）
  delta: 4,                       // 受け渡しの段差の余裕（大きいほど乗り移れる時間が長い）
  K: 24,                          // 最上段の固定板の番号（偶数）
  fixedDepth: 50,                 // 固定板の高さ（上面の低い側から）
  combTop: -950, combBottom: -965, // 櫛のバー: z = 0.8x + c（固定板の下を S + 3 mm 以上あける）
  crankX: 1600,
};
LIFT.tb = LIFT.tp * Math.tan(LIFT.beta * deg);                 // 3.373
LIFT.stroke = 2 * LIFT.rise + 2 * LIFT.tb + 2 * LIFT.delta;     // 50.75
LIFT.r = LIFT.stroke / 2;                                       // クランク半径
LIFT.slotZ = 220;                                               // 下死点でのヨークの溝（=ピン）の高さ
LIFT.crankZ = LIFT.slotZ + LIFT.r;
LIFT.xEnd = LIFT.x0 + LIFT.pitch * LIFT.K;                      // 1900
LIFT.zTop = LIFT.z0 + LIFT.rise * LIFT.K;                       // 680
const slopeK = LIFT.rise / LIFT.pitch;                          // 0.8

const xs = (k) => LIFT.x0 + LIFT.pitch * (k - 1) + 1;
const xe = (k) => LIFT.x0 + LIFT.pitch * k;
const zCombTop = (x) => slopeK * x + LIFT.combTop;
const zCombBot = (x) => slopeK * x + LIFT.combBottom;

// ---------- コマンド ----------
const stages = {};
let cur;
const stage = (name) => { cur = stages[name] = []; };
const C = (command, params) => cur.push({ command, params });
const r3 = (v) => v.map((n) => +n.toFixed(4));

function box(name, [x0, y0, z0], [x1, y1, z1], extra = {}) {
  C('solid.box', { length: +(x1 - x0).toFixed(4), width: +(y1 - y0).toFixed(4), height: +(z1 - z0).toFixed(4), corner: r3([x0, y0, z0]), operation: 'new', body_name: name, name, ...extra });
}
const joinBox = (target, name, a, b) => box(name, a, b, { operation: 'join', targets: [target], body_name: undefined });
const cutBox = (target, name, a, b) => box(name, a, b, { operation: 'cut', targets: [target], body_name: undefined });
function cyl(name, base, axis, radius, height, operation = 'new', targets) {
  C('solid.cylinder', { radius, height, base: r3(base), axis, operation, name, ...(operation === 'new' ? { body_name: name } : { targets }) });
}

// 直線レール: ローカル（u=流れ, v=横, w=上）で作り、行列で置く
const UP = [0, 0, 1];
const sub = (a, b) => a.map((v, i) => v - b[i]);
const add = (a, b) => a.map((v, i) => v + b[i]);
const mul = (a, s) => a.map((v) => v * s);
const len = (a) => Math.hypot(...a);
const norm = (a) => mul(a, 1 / len(a));
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
function frame(P0, P1) {
  const d = norm(sub(P1, P0));
  const v = norm(cross(UP, d));
  const w = cross(d, v);
  return { d, v, w, L: len(sub(P1, P0)), P0 };
}
// 止めピン: 既定で床から 6 mm 出る。速く転がってきたボールは 6 mm を乗り越えるので、
// 前のピン（A）はボールの中心近くまで（12 mm）、後ろのピン（B）は 9 mm 出す
const PIN_UP = 6, PIN_LEN = 31;
const toWorld = (f, [u, v, w]) => add(add(add(f.P0, mul(f.d, u)), mul(f.v, v)), mul(f.w, w));
const matrix = (f) => [0, 1, 2].map((i) => [f.d[i], f.v[i], f.w[i], f.P0[i]].map((n) => +n.toFixed(13))); // 剛体の判定（1e-9）を通る精度

const layout = { units: 'mm', ball: BALL, rail: RAIL, rails: {}, lift: LIFT, parts: {} };

// holes: 床の穴 [[u0,u1]]（ボールを下へ落とす）。L を受け取る関数でもよい
// pins: 床から出入りする止めピン [{name, u, up}]（up: 出た状態で作る）
// endWallLean: 終端の壁の内側の面を上流側へ倒す角度（度）。列に押されたボールを下へ押し付ける
// guard: 入口の側壁を高くする {len, h}（向きの違うシュートから飛び込むボールを受け止める）
function rail(name, P0, P1, { startWall = false, endWall = false, endWallH = RAIL.wh, endWallLean = 0, guard = null, guardEnd = null, door = null, extraBodies = [], holes = [], pins = [] } = {}) {
  const f = frame(P0, P1);
  const half = RAIL.iw / 2, t = RAIL.t;
  C('sketch.create', { plane: 'YZ', name: `${name}Sk` });
  C('sketch.rectangle.two_point', { p0: [-(half + t), -t], p1: [half + t, RAIL.wh] });
  C('sketch.rectangle.two_point', { p0: [-half, 0], p1: [half, RAIL.wh + 1] });
  C('sketch.finish', {});
  C('solid.extrude', { distance: +f.L.toFixed(4), profiles: [{ point: [0, -t / 2] }], operation: 'new', name, body_name: name });
  // 端の止め板はレールの断面全体に重ねて一体にする（内側 3 mm を使う）
  if (startWall) joinBox(name, `${name}StartWall`, [0, -half - t, -t], [t, half + t, RAIL.wh]);
  if (endWall && endWallLean) {
    // XZ 平面のスケッチ（sketch y = -w）。内側の面は床から上へ、上流側に倒れていく
    const tl = Math.tan(endWallLean * deg);
    C('sketch.create', { plane: 'XZ', name: `${name}EndWallSk` });
    const pts = [[f.L - t, -t], [f.L, -t], [f.L, endWallH], [f.L - t - endWallH * tl, endWallH], [f.L - t, 0]];
    C('sketch.line', { points: pts.map(([u, w]) => [+u.toFixed(4), +(-w).toFixed(4)]), closed: true });
    C('sketch.finish', {});
    C('solid.extrude', { distance: RAIL.iw + 2 * t, direction: 'symmetric', operation: 'join', targets: [name], name: `${name}EndWall` });
  } else if (endWall) joinBox(name, `${name}EndWall`, [f.L - t, -half - t, -t], [f.L, half + t, endWallH]);
  const bodies = [name];
  if (door) {
    const [u0, u1] = door;
    cutBox(name, `${name}DoorOpening`, [u0, -half, -t - 0.1], [u1, half, 0.1]);
    box('TrapDoor', [u0 + 0.5, -half + 0.25, -t], [u1 - 0.5, -half + 0.25 + 27.4, 0]);
    bodies.push('TrapDoor');
    layout.parts.trapDoor = {
      hingePoint: toWorld(f, [u0, -half, -t]), axis: f.d,
      openAngle: -90, center: toWorld(f, [(u0 + u1) / 2, 0, 0]), uRange: door,
    };
  }
  if (guard) {
    const gl = Math.min(guard.len, f.L);
    joinBox(name, `${name}GuardL`, [0, -half - t, 0], [gl, -half, guard.h]);
    joinBox(name, `${name}GuardR`, [0, half, 0], [gl, half + t, guard.h]);
  }
  if (guardEnd) {
    const g0 = Math.max(0, f.L - guardEnd.len);
    joinBox(name, `${name}GuardEndL`, [g0, -half - t, 0], [f.L, -half, guardEnd.h]);
    joinBox(name, `${name}GuardEndR`, [g0, half, 0], [f.L, half + t, guardEnd.h]);
  }
  const holeList = typeof holes === 'function' ? holes(f.L) : holes;
  holeList.forEach(([u0, u1], i) => cutBox(name, `${name}Hole${i + 1}`, [u0, -half, -t - 0.1], [u1, half, 0.1]));
  for (const p of pins) {
    cutBox(name, `${name}${p.name}Slot`, [p.u - 2.5, -2.5, -t - 0.1], [p.u + 2.5, 2.5, 0.1]);
    const h = p.h ?? PIN_UP;
    const top = p.up ? h : -1;
    cyl(p.name, [p.u, 0, top - PIN_LEN], [0, 0, 1], 2, PIN_LEN);
    bodies.push(p.name);
    layout.parts[p.name] = { base: toWorld(f, [p.u, 0, 0]), axis: f.w, up: p.up, travel: h + 1 };
  }
  bodies.push(...extraBodies);
  C('solid.move', { bodies, matrix: matrix(f), name: `${name}Place` });
  layout.rails[name] = { P0, P1, L: f.L, d: f.d, v: f.v, w: f.w, holes: holeList };
  return f;
}

// ===== stage 1: レール =====
stage('1-rails');
const tanIn = Math.tan(SLOPE_IN * deg);
// 入力レールはリフトの入口板（固定板 0、8°）の高い側より 0.6 mm 上で終わる
const IN_END_X = xs(0) - 1, IN_END_Z = LIFT.z0 + LIFT.tb + 0.6;
const zIn = (x) => IN_END_Z + (IN_END_X - x) * tanIn;
// 入力レール（端末A → リフト入口）、途中に落とし戸
const inP0 = [20, 0, zIn(20)], inP1 = [IN_END_X, 0, IN_END_Z];
const fIn = frame(inP0, inP1);
const doorCenterX = 575;
const doorU = (doorCenterX - 20) / Math.cos(SLOPE_IN * deg);
rail('RailIn', inP0, inP1, { startWall: true, door: [+(doorU - 16).toFixed(3), +(doorU + 16).toFixed(3)] });

// 出口シュート（リフト上端 → 振り分け）
const exitP0 = [LIFT.xEnd + 2, 0, LIFT.zTop - 1];
const exitP1 = [2000, 0, exitP0[2] - (2000 - exitP0[0]) * tanIn];
rail('RailExit', exitP0, exitP1);

// 振り分けシュート（Z 軸まわりに ±swing 度回る）
const PIVOT = [2006, 0];
const SWING_LEN = 120;
const swingZ0 = exitP1[2] - 1;
const swingP0 = [PIVOT[0], 0, swingZ0];
const swingP1 = [PIVOT[0] + SWING_LEN, 0, swingZ0 - SWING_LEN * tanIn];
rail('SwingChute', swingP0, swingP1);
const swingAngle = Math.asin(30 / SWING_LEN) / deg; // 出口を ±30 mm 振る
layout.parts.swing = { pivot: [PIVOT[0], 0, swingZ0 - RAIL.t], axis: [0, 0, 1], angle: swingAngle, length: SWING_LEN };

// 分岐レール B (+Y) と C (-Y)
const tanBr = Math.tan(SLOPE_BR * deg);
const BR_LEN = 800;
for (const [name, sgn] of [['RailB', 1], ['RailC', -1]]) {
  const a = sgn * swingAngle * deg;
  const start = [PIVOT[0] + (SWING_LEN + 4) * Math.cos(a), (SWING_LEN + 4) * Math.sin(a), swingP1[2] - 1];
  const dirXY = [Math.cos(a), Math.sin(a)];
  const end = [start[0] + BR_LEN * dirXY[0], start[1] + BR_LEN * dirXY[1], start[2] - BR_LEN * tanBr];
  // 終端の手前の床に穴: 受信したボールは下の集合レールへ落ちる
  rail(name, start, end, { endWall: true, holes: (L) => [[L - 35, L - 3]] });
}

// ===== 循環: 集合レール → 止めピン（2 本のエスケープメント）→ 色仕分けシュート → 白・黒の戻りレール =====
// 両方の分岐の穴は同じ x にあるので、+Y 向きのレール 1 本で両方のボールを受ける
const holeCenter = (name) => {
  const r = layout.rails[name];
  const f = frame(r.P0, r.P1);
  return toWorld(f, [r.L - 19, 0, 0]);
};
const HB = holeCenter('RailB'), HC = holeCenter('RailC');
const COL_X = HB[0];
// C の穴の手前から B の穴の先まで。止めピンの手前に約 8 個並べられるよう B の穴の先を長くとる
// （列が B の穴の下まで伸びると、落ちてきたボールが列の上で跳ねて外へ出る）
const COL_Y0 = HC[1] - 24, COL_Y1 = HB[1] + 300;
const colZ0 = Math.min(HB[2], HC[2]) - RAIL.t - RAIL.wh - 3 - 19; // 分岐の床の下を 3 mm 以上あける
const colP0 = [COL_X, COL_Y0, colZ0];
const colP1 = [COL_X, COL_Y1, colZ0 - (COL_Y1 - COL_Y0) * tanIn];
const colL = COL_Y1 - COL_Y0;
const PIN_A_U = colL - 60, PIN_B_U = PIN_A_U - 2 * 12.5 - 2; // 前のピンが 1 個目を、後ろのピンが 2 個目を止める
const fCol = rail('Collector', colP0, colP1, {
  startWall: true, endWall: true, holes: [[colL - 35, colL - 3]],
  // 分岐の終端で跳ね返って落ちてくるボールを受け止めるため、側壁を 35 mm に（分岐の下面まで 3 mm）
  guard: { len: Infinity, h: 35 }, endWallH: 35,
  pins: [{ name: 'PinA', u: PIN_A_U, up: true, h: 12 }, { name: 'PinB', u: PIN_B_U, up: false, h: 9 }],
});
layout.parts.collector = { holeU: colL - 19, pinA: PIN_A_U, pinB: PIN_B_U };

// 色仕分けシュート: 集合レールの穴の真下を回転軸にして -X 向き、8° で速く抜ける。Z 軸まわりに ±sortAngle
// 軸がボールの落ちる点にあるので、どちらに向いていてもボールは同じ場所に落ちる。軸の後ろに 18 mm の尻尾と止め板
const SORT_LEN = 120, SORT_SLOPE = 5, SORT_TAIL = 18; // 5°: 戻りレールへの乗り移りで跳ねない速さ（出口で約 0.4 m/s）
const tanSort = Math.tan(SORT_SLOPE * deg);
const colHole = toWorld(fCol, [colL - 19, 0, 0]);
const SORT_PIVOT = [COL_X, colHole[1]];
// 軸での床の高さ: 落ちたボールの頂点が集合レールの床の下面より 1 mm 下（でないと穴の縁に引っかかって転がらない）
const sortZ0 = colHole[2] - RAIL.t - BALL - 1;
const sortP0 = [SORT_PIVOT[0] + SORT_TAIL, SORT_PIVOT[1], sortZ0 + SORT_TAIL * tanSort];
const sortP1 = [SORT_PIVOT[0] - SORT_LEN, SORT_PIVOT[1], sortZ0 - SORT_LEN * tanSort];
rail('SortChute', sortP0, sortP1, { startWall: true });
const sortAngle = Math.asin(30 / SORT_LEN) / deg;
layout.parts.sorter = { pivot: [SORT_PIVOT[0], SORT_PIVOT[1], sortZ0 - RAIL.t], axis: [0, 0, 1], angle: sortAngle, length: SORT_LEN, W: sortAngle, B: -sortAngle };

// 戻りレール: 仕分けシュートの出口から端末Aのマガジンの上まで（穴からマガジンへ落ちる）
// マガジンは落とし穴の両側に置く: シャトルの穴が、もう一方のマガジンの下を通らない（通るとボールが落ちて挟まる）
const MAG_Y = { W: -45, B: 45 };
const DROP_X = 60;
// マガジンは 4 個で満杯。満杯のときいちばん上のボールの頂点が戻りレールの床より 0.5 mm 下になる高さで終える
// （上に出ていると、次のボールが乗り上げて後ろの列に押され、終端の壁に挟まって止まる）
const DECK_TOP = zIn(DROP_X) + BALL + 2.3 + 5;
const SHUTTLE_H = 23.8, MAG_FULL = 4, RETURN_LEAN = 25;
const RETURN_END_FLOOR = DECK_TOP + 0.2 + SHUTTLE_H + BALL * MAG_FULL + 0.5;
const returnEnd = {};
for (const [color, sgn] of [['W', 1], ['B', -1]]) {
  const a = Math.PI + sgn * sortAngle * deg; // -X 向きを ±回す
  // 戻りレールは仕分けシュートの向きと最大 20° ずれるので、10 mm 離して角が振り回し範囲に入らないようにする
  const S = [SORT_PIVOT[0] + (SORT_LEN + 10) * Math.cos(a), SORT_PIVOT[1] + (SORT_LEN + 10) * Math.sin(a), sortP1[2] - 1];
  const M = [DROP_X, MAG_Y[color]];
  const dxy = norm([M[0] - S[0], M[1] - S[1], 0]);
  // 終端の傾いた壁に当たって止まったボールの中心が、ちょうどマガジンの真上に来るようにする
  const REST = RAIL.t + (BALL / 2) * Math.tan(RETURN_LEAN * deg) + (BALL / 2) / Math.cos(RETURN_LEAN * deg);
  layout.parts.returnRest = REST;
  const Lxy = Math.hypot(M[0] - S[0], M[1] - S[1]) + REST;
  const slope = (S[2] - RETURN_END_FLOOR) / (Lxy - REST);
  layout.parts[`return${color}Slope`] = Math.atan(slope) / deg;
  const P1 = [S[0] + dxy[0] * Lxy, S[1] + dxy[1] * Lxy, S[2] - Lxy * slope];
  // 終端の壁は高く、内側へ倒す: 列に押されたボールが壁に挟まって浮かず、下の穴へ押し付けられる
  const f = rail(`Return${color}`, S, P1, {
    endWall: true, endWallH: 45, endWallLean: RETURN_LEAN, holes: (L) => [[L - REST - 13.5, L - REST + 13.5]],
    guard: { len: 150, h: 40 }, // 仕分けシュートとは最大 20° 向きが違うので、入口の側壁を高くして受け止める
    guardEnd: { len: 400, h: 40 }, // 終端側は列が押し合い、マガジンへ 1 個落ちるたびに列が動くので、飛び出さないよう高くする
  });
  returnEnd[color] = toWorld(f, [f.L - REST, 0, 0]);
}
// マガジンの上端（ブリッジ）は低い方の戻りレールの床の下 0.5 mm
const MAG_TOP = Math.min(returnEnd.W[2], returnEnd.B[2]) - RAIL.t - 0.5 - 6;

// ===== stage 2: 階段式リフト =====
stage('2-lift');
const WALL_Y = RAIL.iw / 2; // 14
// 側板（透明アクリルの想定）。軸穴とガイドピンを持つ
box('LiftFrame', [IN_END_X, WALL_Y, 60], [LIFT.xEnd + 2, WALL_Y + 3, 720]);
joinBox('LiftFrame', 'LiftWallL', [IN_END_X, -WALL_Y - 3, 60], [LIFT.xEnd + 2, -WALL_Y, 720]);
// 固定板（両側の側板に固定）。0 番は入口板: 待っているボールを 8° で歯へ送り出す
C('sketch.create', { plane: 'XZ', name: 'FixedPlatesSk' });
const fixedPlates = [];
for (let j = 0; j <= LIFT.K; j += 2) {
  const zl = LIFT.z0 + LIFT.rise * j, zh = zl + LIFT.tb, zb = zl - LIFT.fixedDepth;
  const pts = [[xs(j), zb], [xe(j), zb], [xe(j), zl], [xs(j), zh]];
  fixedPlates.push({ j, x: [xs(j), xe(j)], zLow: zl, zHigh: zh, zBottom: zb });
  C('sketch.line', { points: pts.map(([x, z]) => [+x.toFixed(4), +(-z).toFixed(4)]), closed: true });
}
C('sketch.finish', {});
C('solid.extrude', { distance: RAIL.iw + 1, direction: 'symmetric', operation: 'join', targets: ['LiftFrame'], name: 'FixedPlates' });
// ガイドピン（櫛の縦溝に入る）
const guidePins = [[1400, 120], [1800, 440]];
guidePins.forEach(([x, z], i) => cyl(`GuidePin${i + 1}`, [x, -WALL_Y - 3, z], [0, 1, 0], 4, 2 * WALL_Y + 6, 'join', ['LiftFrame']));
// クランク軸の穴
cyl('CrankBearingHole', [LIFT.crankX, -WALL_Y - 4, LIFT.crankZ], [0, 1, 0], 5.5, 5, 'cut', ['LiftFrame']);
// 読み取りセンサー（固定板 12 の外側。宛先を 6 周期先読みする）
const SENSOR_PLATE = 12;
joinBox('LiftFrame', 'HeaderSensor', [xs(SENSOR_PLATE), WALL_Y + 3, LIFT.z0 + 20 * SENSOR_PLATE + 2], [xe(SENSOR_PLATE), WALL_Y + 13, LIFT.z0 + 20 * SENSOR_PLATE + 22]);
// モーター台
box('Motor', [LIFT.crankX - 20, -100, LIFT.crankZ - 20], [LIFT.crankX + 20, -60, LIFT.crankZ + 20]);
joinBox('Motor', 'MotorPost', [LIFT.crankX - 10, -90, 0], [LIFT.crankX + 10, -70, LIFT.crankZ - 20]);

// 動く櫛（歯 = 可動板、下のバーでつながる）
C('sketch.create', { plane: 'XZ', name: 'CombSk' });
const moving = [];
{
  const xa = xs(1), xb = xe(LIFT.K - 1);
  const pts = [[xa, zCombBot(xa)], [xb, zCombBot(xb)]];
  for (let k = LIFT.K - 1; k >= 1; k -= 2) {
    const zl = LIFT.z0 + LIFT.rise * (k - 1) - LIFT.tb - LIFT.delta, zh = zl + LIFT.tb;
    moving.push({ k, x: [xs(k), xe(k)], zLow: zl, zHigh: zh });
    pts.push([xe(k), zCombTop(xe(k))], [xe(k), zl], [xs(k), zh], [xs(k), zCombTop(xs(k))]);
  }
  C('sketch.line', { points: pts.map(([x, z]) => [+x.toFixed(4), +(-z).toFixed(4)]), closed: true });
}
C('sketch.finish', {});
C('solid.extrude', { distance: RAIL.iw - 1, direction: 'symmetric', operation: 'new', name: 'LiftComb', body_name: 'LiftComb' });

// スコッチヨーク（横溝）とガイド板（縦溝）: 櫛と一体、y = 4..12
function combPlate(name, poly, slot) {
  C('sketch.create', { plane: 'XZ', name: `${name}Sk` });
  C('sketch.line', { points: poly.map(([x, z]) => [+x.toFixed(4), +(-z).toFixed(4)]), closed: true });
  C('sketch.slot.overall', { p0: [+slot[0][0].toFixed(4), +(-slot[0][1]).toFixed(4)], p1: [+slot[1][0].toFixed(4), +(-slot[1][1]).toFixed(4)], width: 8.6 });
  C('sketch.finish', {});
  C('solid.extrude', { distance: 8, start_offset: 4, operation: 'join', targets: ['LiftComb'], name });
}
{
  const X = LIFT.crankX;
  combPlate('Yoke', [[X - 40, 200], [X + 40, 200], [X + 40, zCombTop(X + 40) - 5], [X - 40, zCombTop(X - 40) - 5]],
    [[X - LIFT.r - 9.3, LIFT.slotZ], [X + LIFT.r + 9.3, LIFT.slotZ]]);
  guidePins.forEach(([x, z], i) => {
    const top = z + 4.3, bot = top - 8.6 - LIFT.stroke;
    combPlate(`Guide${i + 1}`, [[x - 20, bot - 10], [x + 20, bot - 10], [x + 20, zCombTop(x + 20) - 5], [x - 20, zCombTop(x - 20) - 5]],
      [[x, bot], [x, top]]);
  });
}
// クランク（円板 + ピン + 軸）
cyl('Crank', [LIFT.crankX, -12, LIFT.crankZ], [0, 1, 0], 30, 8);
cyl('CrankPin', [LIFT.crankX, -4, LIFT.slotZ], [0, 1, 0], 4, 16, 'join', ['Crank']);
cyl('CrankAxle', [LIFT.crankX, -60, LIFT.crankZ], [0, 1, 0], 5, 48, 'join', ['Crank']);
layout.lift.fixedPlates = fixedPlates;
layout.lift.moving = moving;
layout.lift.sensorPlate = SENSOR_PLATE;
layout.lift.crank = { center: [LIFT.crankX, 0, LIFT.crankZ], axis: [0, 1, 0], r: LIFT.r };

// ===== stage 3: 端末A（ディスペンサー） =====
stage('3-dispenser');
const DROP = [60, 0];
const deckTop = DECK_TOP; // レール上のボールの上に 2.3 mm のすき間
const deckBot = deckTop - 5;
// マガジンは白 y=-45、黒 y=+45。戻りレールが上から入れる
const DECK_Y = [-190, 255];
// シャトルは ±130 mm: どちらの位置でも、反対側のマガジンの下を 25 mm 以上の余裕で塞ぐ（縁ぎりぎりだとボールが落ちる）
const SHUTTLE_HALF = 130;
box('Dispenser', [20, DECK_Y[0], deckBot], [110, DECK_Y[1], deckTop]);
cyl('DropHole', [DROP[0], DROP[1], deckBot - 1], [0, 0, 1], 14, 7, 'cut', ['Dispenser']);
const shH = SHUTTLE_H;
joinBox('Dispenser', 'GuideBarA', [30, DECK_Y[0], deckTop], [35, DECK_Y[1], deckTop + 24]);
joinBox('Dispenser', 'GuideBarB', [85, DECK_Y[0], deckTop], [90, DECK_Y[1], deckTop + 24]);
const magBot = deckTop + 24.5, magTop = MAG_TOP;
for (const i of ['W', 'B']) {
  cyl(`Mag${i}`, [DROP[0], MAG_Y[i], magBot], [0, 0, 1], 17, magTop - magBot + 1, 'join', ['Dispenser']);
}
joinBox('Dispenser', 'Column1', [92, 120, deckTop], [108, 140, magTop + 6]);
joinBox('Dispenser', 'Column2', [92, -140, deckTop], [108, -120, magTop + 6]);
joinBox('Dispenser', 'Bridge', [40, -140, magTop], [108, 140, magTop + 6]);
for (const i of ['W', 'B']) cyl(`MagBore${i}`, [DROP[0], MAG_Y[i], magBot - 0.1], [0, 0, 1], 14, magTop - magBot + 7, 'cut', ['Dispenser']);
joinBox('Dispenser', 'Actuator', [45, 190, deckTop], [75, 250, deckTop + 30]);
for (const [x, y] of [[20, DECK_Y[0]], [100, DECK_Y[0]], [20, DECK_Y[1] - 10], [100, DECK_Y[1] - 10]]) joinBox('Dispenser', `DeckLeg${x}_${y}`, [x, y, 0], [x + 10, y + 10, deckBot]);
// シャトル（Y 方向に動く。穴 1 個でボールを 1 個運ぶ）。0 で落とし穴、-45 で白、+45 で黒
box('Shuttle', [35.5, -SHUTTLE_HALF, deckTop + 0.2], [84.5, SHUTTLE_HALF, deckTop + 0.2 + shH]);
cyl('ShuttleHole', [DROP[0], 0, deckTop], [0, 0, 1], 14, 25, 'cut', ['Shuttle']);
layout.parts.dispenser = { drop: [DROP[0], 0, deckTop], deckTop, magazines: { W: [DROP[0], MAG_Y.W], B: [DROP[0], MAG_Y.B] }, shuttleTravel: MAG_Y.B, magBottom: magBot, magTop };

// ===== stage 4: 受け皿・脚・受信端末 =====
stage('4-misc');
box('Bin', [515, -70, 0], [635, 70, 60]);
cutBox('Bin', 'BinInside', [518, -67, 3], [632, 67, 61]);
const legs = [];
const railLeg = (name, f, u) => {
  const p = toWorld(f, [u, 0, -RAIL.t]);
  legs.push(name);
  box(name, [p[0] - 6, p[1] - 6, 0], [p[0] + 6, p[1] + 6, p[2] + 0.5]);
};
railLeg('LegIn1', fIn, 300);
railLeg('LegIn2', fIn, 900);
railLeg('LegIn3', fIn, fIn.L - 20);
railLeg('LegExit', frame(exitP0, exitP1), 50);
cyl('SwingPost', [PIVOT[0], 0, 0], [0, 0, 1], 6, swingZ0 - RAIL.t - 0.6); // 0.6 mm の軸受けすき間
for (const [name, sgn] of [['B', 1], ['C', -1]]) {
  const r = layout.rails[`Rail${name}`];
  const f = frame(r.P0, r.P1);
  railLeg(`Leg${name}1`, f, 300);
  railLeg(`Leg${name}2`, f, 700); // 集合レールに当たらない位置
  // 受信端末の箱（レールの終端の先）
  const c = toWorld(f, [r.L + 3 + 50, 0, 0]);
  box(`Terminal${name}`, [c[0] - 50, c[1] - 50, 0], [c[0] + 50, c[1] + 50, c[2] + 60]); // 仕分けシュートの尻尾に当たらない大きさ
  layout.parts[`terminal${name}`] = { center: c };
}
// 循環レールの脚と支柱
railLeg('LegCol1', fCol, 150);
railLeg('LegCol2', fCol, 400);
for (const color of ['W', 'B']) {
  const r = layout.rails[`Return${color}`];
  const f = frame(r.P0, r.P1);
  // 白の戻りレールは入力レールと受け皿の近くを通るので、その間（x≈490, y≈38）に脚を置く
  for (const u of color === 'W' ? [300, 1000, 1700, 2300] : [300, 1000, 1700, 2400]) railLeg(`LegRet${color}${u}`, f, u);
}
{
  const s = layout.parts.sorter;
  // 8° のシュートは軸から 6 mm 先で 0.84 mm 下がるので、すき間を 1.2 mm とる
  cyl('SortPost', [s.pivot[0], s.pivot[1], 0], [0, 0, 1], 6, s.pivot[2] - 6 * Math.tan(SORT_SLOPE * deg) - 1.2);
  // 止めピンのソレノイド（集合レールの床の下）
  for (const p of ['PinA', 'PinB']) {
    const b = layout.parts[p].base;
    box(`${p}Solenoid`, [b[0] - 8, b[1] - 8, b[2] - 60], [b[0] + 8, b[1] + 8, b[2] - 40]);
    legs.push(`${p}Solenoid`);
  }
}

// ===== stage 5: 部品をコンポーネントに分けて関節を付ける =====
stage('5-assembly');
const comps = {
  Frame: ['RailIn', 'RailExit', 'RailB', 'RailC', 'Collector', 'ReturnW', 'ReturnB', 'LiftFrame', 'Motor', 'Dispenser', 'Bin', 'SwingPost', 'SortPost', 'TerminalB', 'TerminalC', ...new Set(legs)],
  Comb: ['LiftComb'], Crank: ['Crank'], Shuttle: ['Shuttle'], Door: ['TrapDoor'], Swing: ['SwingChute'],
  Sorter: ['SortChute'], PinA: ['PinA'], PinB: ['PinB'],
};
for (const [name, bodies] of Object.entries(comps)) {
  C('component.create', { name, parent: 'root', activate: false });
  C('component.move_bodies', { bodies, component: name });
}
C('occurrence.ground', { occurrence: 'Frame:1', grounded: true });
const cr = layout.lift.crank.center;
C('joint.create', { type: 'revolute', name: 'CrankShaft', flip: true, quiet: true,
  a: { occurrence: 'Frame', point: cr, z: [0, 1, 0] }, b: { occurrence: 'Crank', point: cr, z: [0, 1, 0] } });
C('joint.create', { type: 'slider', name: 'CombLift', flip: true, quiet: true, limits: [[0, +LIFT.stroke.toFixed(3)]],
  a: { occurrence: 'Frame', point: [LIFT.crankX, 0, LIFT.slotZ], z: [0, 0, 1] }, b: { occurrence: 'Comb', point: [LIFT.crankX, 0, LIFT.slotZ], z: [0, 0, 1] } });
const pin = [LIFT.crankX, 8, LIFT.slotZ];
C('joint.create', { type: 'pin_slot', name: 'YokePin', flip: true, quiet: true,
  a: { occurrence: 'Comb', frame: { origin: pin, z: [0, 1, 0], x: [1, 0, 0] } }, b: { occurrence: 'Crank', frame: { origin: pin, z: [0, 1, 0], x: [1, 0, 0] } } });
const sh = layout.parts.dispenser;
const so = layout.parts.sorter;
C('joint.create', { type: 'revolute', name: 'SorterPivot', flip: true, quiet: true, limits: [[-so.angle, so.angle].map((v) => +v.toFixed(3))],
  a: { occurrence: 'Frame', point: r3(so.pivot), z: [0, 0, 1] }, b: { occurrence: 'Sorter', point: r3(so.pivot), z: [0, 0, 1] } });
for (const p of ['PinA', 'PinB']) {
  const pp = layout.parts[p];
  // ピンは床の法線（w）に沿って動く。A は出た状態、B は引っ込んだ状態で作ってある
  C('joint.create', { type: 'slider', name: `${p}Stroke`, flip: true, quiet: true, limits: [pp.up ? [-pp.travel, 0] : [0, pp.travel]],
    a: { occurrence: 'Frame', point: r3(pp.base), z: r3(pp.axis) }, b: { occurrence: p, point: r3(pp.base), z: r3(pp.axis) } });
}
C('joint.create', { type: 'slider', name: 'ShuttleSlide', flip: true, quiet: true, limits: [[MAG_Y.W, MAG_Y.B]],
  a: { occurrence: 'Frame', point: [DROP[0], 0, sh.deckTop], z: [0, 1, 0] }, b: { occurrence: 'Shuttle', point: [DROP[0], 0, sh.deckTop], z: [0, 1, 0] } });
const td = layout.parts.trapDoor;
C('joint.create', { type: 'revolute', name: 'DoorHinge', flip: true, quiet: true, limits: [[-90, 0]],
  a: { occurrence: 'Frame', point: r3(td.hingePoint), z: r3(td.axis) }, b: { occurrence: 'Door', point: r3(td.hingePoint), z: r3(td.axis) } });
const sw = layout.parts.swing;
C('joint.create', { type: 'revolute', name: 'SwingPivot', flip: true, quiet: true, limits: [[-sw.angle, sw.angle].map((v) => +v.toFixed(3))],
  a: { occurrence: 'Frame', point: r3(sw.pivot), z: [0, 0, 1] }, b: { occurrence: 'Swing', point: r3(sw.pivot), z: [0, 0, 1] } });

for (const [name, cmds] of Object.entries(stages)) {
  writeFileSync(join(OUT, `stage-${name}.json`), JSON.stringify({ commands: cmds }, null, 1));
  console.log(name, cmds.length, 'commands');
}
writeFileSync('src/layout.json', JSON.stringify(layout, (k, v) => (typeof v === 'number' ? +v.toFixed(4) : v), 1));
console.log('stroke', LIFT.stroke.toFixed(3), 'crank r', LIFT.r.toFixed(3), 'swing', swingAngle.toFixed(3), 'deckTop', deckTop.toFixed(2));
