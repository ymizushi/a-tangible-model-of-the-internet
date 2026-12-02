// インターネット物理モデル（コンパクト版）の機械を SolidCraft で組み立てるコマンド列を生成する。
// 単位 mm、Z 上。node cad/gen-machine.mjs <出力フォルダ>
// 出力: stage-*.json（SolidCraft の batch に渡す）と src/layout.json（シミュレーター用の寸法）
//
// 配置（上から見て）:
//   端末A（マガジン 2 本とシャトル）は リフトの +Y 側。入力レールは -Y 向きに、最後の急な坂から櫛の 1 枚目へ横から入る。
//   リフト（+X 向きに上る）→ 出口 → 振り分けシュート（B / C / 捨てる の 3 位置）
//   → B と C の出口の下の V 字の受信レール（ここが受信端末 B・C）
//   → 真ん中のすき間から色仕分けシュート → 白・黒の戻りレール → 端末A のマガジン
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const OUT = process.argv[2] || 'C:/Users/mizus/Develop/solidcraft/internet-model';   // SolidCraft が読めるフォルダ
mkdirSync(OUT, { recursive: true });

// ---------- 寸法 ----------
const BALL = 25;
const RAIL = { iw: 28, t: 3, wh: 16 };
const SLOPE_IN = 2.5;
const deg = Math.PI / 180;
const tanIn = Math.tan(SLOPE_IN * deg);

// 階段式リフト（相対寸法は長い版と同じ。段数だけ 24 → 16）
const LIFT = { x0: 100, z0: 200, tp: 24, pitch: 25, rise: 20, beta: 8, delta: 4, K: 16, fixedDepth: 50 };
LIFT.tb = LIFT.tp * Math.tan(LIFT.beta * deg);
LIFT.stroke = 2 * LIFT.rise + 2 * LIFT.tb + 2 * LIFT.delta;
LIFT.r = LIFT.stroke / 2;
LIFT.xEnd = LIFT.x0 + LIFT.pitch * LIFT.K;
LIFT.zTop = LIFT.z0 + LIFT.rise * LIFT.K;
const slopeK = LIFT.rise / LIFT.pitch;
const xs = (k) => LIFT.x0 + LIFT.pitch * (k - 1) + 1;
const xe = (k) => LIFT.x0 + LIFT.pitch * k;
// 櫛のバー: 固定板の下面より（ストローク + 3 mm）以上低く
const zCombTop = (x) => slopeK * (x - LIFT.x0) + LIFT.z0 - 110;
const zCombBot = (x) => zCombTop(x) - 15;
LIFT.crankX = LIFT.x0 + 200;
LIFT.slotZ = zCombBot(LIFT.crankX) - 95;
LIFT.crankZ = LIFT.slotZ + LIFT.r;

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
const toWorld = (f, [u, v, w]) => add(add(add(f.P0, mul(f.d, u)), mul(f.v, v)), mul(f.w, w));
const matrix = (f) => [0, 1, 2].map((i) => [f.d[i], f.v[i], f.w[i], f.P0[i]].map((n) => +n.toFixed(13)));
const layout = { units: 'mm', ball: BALL, rail: RAIL, rails: {}, lift: LIFT, parts: {} };

// U 字レール。holes: 床の穴、guard/guardEnd: 入口側・終端側の側壁を高く、endWallLean: 終端の壁を内側へ倒す
// trimStart: { sides: [-1, 1], len }: 入口側の側壁（-1 = -v 側、1 = +v 側）を len だけ削る
// trimEnd: { len }: 終端側の両方の側壁を len だけ削る（急なレールの終端で、傾いた壁の上端が前に出ないように）
function rail(name, P0, P1, { startWall = false, endWall = false, endWallH = RAIL.wh, endWallLean = 0, guard = null, guardEnd = null, holes = [], trimStart = null, trimEnd = null } = {}) {
  const f = frame(P0, P1);
  const half = RAIL.iw / 2, t = RAIL.t;
  C('sketch.create', { plane: 'YZ', name: `${name}Sk` });
  C('sketch.rectangle.two_point', { p0: [-(half + t), -t], p1: [half + t, RAIL.wh] });
  C('sketch.rectangle.two_point', { p0: [-half, 0], p1: [half, RAIL.wh + 1] });
  C('sketch.finish', {});
  C('solid.extrude', { distance: +f.L.toFixed(4), profiles: [{ point: [0, -t / 2] }], operation: 'new', name, body_name: name });
  if (startWall) joinBox(name, `${name}StartWall`, [0, -half - t, -t], [t, half + t, startWall === true ? RAIL.wh : startWall]);
  if (endWall && endWallLean) {
    const tl = Math.tan(endWallLean * deg);
    C('sketch.create', { plane: 'XZ', name: `${name}EndWallSk` });
    const pts = [[f.L - t, -t], [f.L, -t], [f.L, endWallH], [f.L - t - endWallH * tl, endWallH], [f.L - t, 0]];
    C('sketch.line', { points: pts.map(([u, w]) => [+u.toFixed(4), +(-w).toFixed(4)]), closed: true });
    C('sketch.finish', {});
    C('solid.extrude', { distance: RAIL.iw + 2 * t, direction: 'symmetric', operation: 'join', targets: [name], name: `${name}EndWall` });
  } else if (endWall) joinBox(name, `${name}EndWall`, [f.L - t, -half - t, -t], [f.L, half + t, endWallH]);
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
  if (trimStart) {
    for (const side of trimStart.sides) {
      const [v0, v1] = side < 0 ? [-half - t - 0.1, -half] : [half, half + t + 0.1];
      cutBox(name, `${name}TrimStart${side < 0 ? 'L' : 'R'}`, [-0.1, v0, 0], [trimStart.len, v1, RAIL.wh + 0.1]);
    }
  }
  if (trimEnd) {
    cutBox(name, `${name}TrimEndL`, [f.L - trimEnd.len, -half - t - 0.1, 0], [f.L + 0.1, -half, RAIL.wh + 0.1]);
    cutBox(name, `${name}TrimEndR`, [f.L - trimEnd.len, half, 0], [f.L + 0.1, half + t + 0.1, RAIL.wh + 0.1]);
  }
  C('solid.move', { bodies: [name], matrix: matrix(f), name: `${name}Place` });
  layout.rails[name] = { P0, P1, L: f.L, d: f.d, v: f.v, w: f.w, holes: holeList };
  return f;
}

// ===== stage 1: レール =====
stage('1-rails');
// 入力レール: 端末A（+Y 側）から -Y 向きに、+Y の側板の開口から櫛の 1 枚目（可動板 1）の上へ横から入る。
// 可動板 1 が下にいるときだけ、先頭のボールがその上へ転がり込み、そのまま真上へ持ち上げられる。
// 可動板 1 が上がっている間は、その歯の側面が入口をふさぐ（1 個ずつ入れるゲートを兼ねる）。
// （固定の入口板へ横から入れると、列に押された先頭のボールが奥の側板に押し付けられ、摩擦で止まって詰まる）
const ENTRY_X = xs(1) + LIFT.tp / 2;                   // 可動板 1 の中央（x = 113）
const WALL_Y = RAIL.iw / 2;                             // リフト側板の内面（14）
const IN_END_Y = WALL_Y + 4, IN_LEN = 420;             // 側板の外面から 1 mm あける
// 可動板 1 が一番下にいるときの入口での上面より 6 mm 上。板の上面が坂の終端より低い時間が 1 回転の約 22 %
// （クランク ±39°、1 回転/秒で 0.22 秒）あり、20° の坂で勢いのついたボールは約 0.17 秒で入りきる。
// 段差を大きくすると（15 mm）、次のボールが先のボールの上に乗りかかり、先のボールと一緒に持ち上げられて外へ落ちる
const IN_END_Z = LIFT.z0 - LIFT.delta - LIFT.tb / 2 + 6;
// 入口の手前 22 mm は 20° の急な下り坂。待っている先頭のボールは坂に押されて櫛の歯の側面に寄りかかり、
// 歯が下がった瞬間に勢いよく（2.3 m/s²）転がり込む（2.5° のままだと遅く、半分入ったところで上がってきた板の角にすくわれて外へ飛ぶ）
// 坂の終端は鉛直に切る（軸に直角な端面だと、傾いた側壁の上端が側板に食い込む。側壁を削ると、
// 半分入ったところで上がってきた板にすくわれたボールが横へ逃げて落ちる）。側壁は側板の開口のすぐ手前まである
const RAMP_LEN = 22, RAMP_SLOPE = 20, RAMP_GAP = 1, tanRamp = Math.tan(RAMP_SLOPE * deg);
const rampP1 = [ENTRY_X, IN_END_Y - 4, IN_END_Z - 4 * tanRamp];
const rampP0 = [ENTRY_X, IN_END_Y + RAMP_LEN, IN_END_Z + RAMP_LEN * tanRamp];
rail('RailInRamp', rampP0, rampP1);
cutBox('RailInRamp', 'RailInRampEndCut', [ENTRY_X - 30, IN_END_Y - 10, IN_END_Z - 30], [ENTRY_X + 30, IN_END_Y, IN_END_Z + 40]);
const inP1 = [ENTRY_X, rampP0[1] + RAMP_GAP, rampP0[2] + RAMP_GAP * tanIn];
const inP0 = [ENTRY_X, inP1[1] + IN_LEN - RAMP_LEN - RAMP_GAP, inP1[2] + (IN_LEN - RAMP_LEN - RAMP_GAP) * tanIn];
const fIn = rail('RailIn', inP0, inP1, { startWall: true });
const DROP = toWorld(fIn, [40, 0, 0]);                  // 端末A の落とし穴の真下（レール床）

// 出口シュート（リフト上端 → 振り分け）
const exitP0 = [LIFT.xEnd + 3, 0, LIFT.zTop - 1];
const exitP1 = [LIFT.xEnd + 60, 0, exitP0[2] - 58 * tanIn];
rail('RailExit', exitP0, exitP1);

// 振り分けシュート: Z 軸まわりに B（+19.5°）/ C（-19.5°）/ 捨てる（-56°）
// 軸は出口シュートの端から 13.5 mm 先（捨てる位置 -45° でシュートの根元の角 17·sin45° = 12 mm が出口に当たらない）
const PIVOT = [exitP1[0] + 13.5, 0];
const SWING_LEN = 120;
const swingZ0 = exitP1[2] - 1;
const swingP1 = [PIVOT[0] + SWING_LEN, 0, swingZ0 - SWING_LEN * tanIn];
// 回した位置では、側壁の根元の端面が入ってくるボールの通り道に出る（-45° で中心線から 12.2 mm、±19.5° で 13.2 mm。
// ボールは 1.5 mm 左右にずれて来るので、端面に正面からぶつかって止まる）。両側の側壁の根元 5 mm を削り、角にかすめるだけにする
rail('SwingChute', [PIVOT[0], 0, swingZ0], swingP1, { trimStart: { sides: [-1, 1], len: 5 } });
// 軸のまわりの丸い床（半径 13 mm）。回した位置ではシュートの床の始まりが軸を通る斜めの線になり、
// 出口シュートから渡ってくるボールの下に三角の穴があく（-45° で +Y 側へ落ちる）。丸いので回しても出口に当たらない
cyl('SwingDisc', [PIVOT[0], 0, swingZ0 - RAIL.t], [0, 0, 1], 13, RAIL.t, 'join', ['SwingChute']);
const SW = { B: Math.asin(40 / SWING_LEN) / deg, C: -Math.asin(40 / SWING_LEN) / deg, DROP: -45 };
layout.parts.swing = { pivot: [PIVOT[0], 0, swingZ0 - RAIL.t], axis: [0, 0, 1], length: SWING_LEN, ...SW };

// 受信レール（端末B・C）: V 字。振り分けシュートの B（+Y）・C（-Y）の出口から落ちたボールを受け、
// どちらも中央（y = 0）へ流れて、2 本のレールの端の間のすき間（28 mm）から色仕分けシュートへ落ちる。
// B と C で穴までの距離が同じなので、リフトから出た順番と間隔のまま穴に届く
// （1 本のレールの端に穴があると、遠い側に落ちたボールに近い側のボールが追いつき、色仕分けが間に合わない）
const LAND_R = SWING_LEN + 10;                           // ボールが落ちる位置（軸からの距離）
const CATCH_X = PIVOT[0] + LAND_R * Math.cos(SW.B * deg);
const landY = LAND_R * Math.sin(SW.B * deg);            // ±43
const swingOutFloorBottom = swingP1[2] - RAIL.t;
const CATCH_H = 35;                                      // 側壁 35 mm（落ちてくるボールを受け止める）
const catchZLand = swingOutFloorBottom - 2 - CATCH_H;    // 振り分けシュートの下を 2 mm あける
const HOLE_HALF = 14;                                     // 中央のすき間の半分
const CATCH_OUT = landY + 24;
const catchZOut = catchZLand + 24 * tanIn, catchZEnd = catchZLand - (landY - HOLE_HALF) * tanIn;
const catchRails = {};
for (const [name, s] of [['CatchB', 1], ['CatchC', -1]]) {
  catchRails[name] = rail(name, [CATCH_X, s * CATCH_OUT, catchZOut], [CATCH_X, s * HOLE_HALF, catchZEnd], {
    startWall: CATCH_H, guard: { len: Infinity, h: CATCH_H },
  });
}
const catchHole = [CATCH_X, 0, catchZEnd];
layout.parts.catch = { landY, holeHalf: HOLE_HALF, hole: catchHole };

// 端末A の向き: 長い版の端末A（レールは +X、シャトルは Y）を -90° 回して置く → レールは -Y、シャトルは X
const DISP_ROT = -90;
const MAG_OFF = { W: -45, B: 45 };                        // シャトルの軸に沿ったマガジンの位置
const shuttleAxis = [1, 0, 0];                            // 回した後のシャトルの軸（元の +Y）
const magXY = (c) => add(DROP.slice(0, 2), mul(shuttleAxis.slice(0, 2), MAG_OFF[c]));

// 色仕分けシュート: 受信レールのすき間の真下を軸に、2 つのマガジンの中間を向く、8°。±14° 回して白・黒の戻りレールへ
// （戻りレールはシュートとほぼ同じ向きに平行に並ぶので、シュートの振れる範囲の外から真っすぐ始められる）
// 短く急にして、ボールが約 0.5 秒で抜ける（次のボールが来る前に向きを変えられる）
const SORT_LEN = 80, SORT_SLOPE = 8, SORT_TAIL = 18, SORT_SWING = 14;
const tanSort = Math.tan(SORT_SLOPE * deg);
const SORT_PIVOT = [catchHole[0], catchHole[1]];
const sortZ0 = catchHole[2] - RAIL.t - BALL - 1;         // 落ちたボールの頂点が回収レールの下面より 1 mm 下
const magMid = mul(add(magXY('W'), magXY('B')), 0.5);
const sortU = norm([magMid[0] - SORT_PIVOT[0], magMid[1] - SORT_PIVOT[1], 0]);
const sortYaw = Math.atan2(sortU[1], sortU[0]) / deg;
const sortP0 = [SORT_PIVOT[0] - SORT_TAIL * sortU[0], SORT_PIVOT[1] - SORT_TAIL * sortU[1], sortZ0 + SORT_TAIL * tanSort];
const sortP1 = [SORT_PIVOT[0] + SORT_LEN * sortU[0], SORT_PIVOT[1] + SORT_LEN * sortU[1], sortZ0 - SORT_LEN * tanSort];
rail('SortChute', sortP0, sortP1, { startWall: true });
// 白のマガジンがシュートの左（+回転側）にあれば白 = +SORT_SWING
const wSide = Math.sign((magXY('W')[0] - magXY('B')[0]) * -sortU[1] + (magXY('W')[1] - magXY('B')[1]) * sortU[0]) || 1;
const sortAngle = SORT_SWING;
const SORT_SIGN = { W: wSide, B: -wSide };
layout.parts.sorter = { pivot: [SORT_PIVOT[0], SORT_PIVOT[1], sortZ0 - RAIL.t], axis: [0, 0, 1], yaw: sortYaw, angle: sortAngle, length: SORT_LEN, W: wSide * sortAngle, B: -wSide * sortAngle };
const DECK_TOP = DROP[2] + BALL + 2.3 + 5;
const SHUTTLE_H = 23.8, MAG_FULL = 4, RETURN_LEAN = 25;
const RETURN_END_FLOOR = DECK_TOP + 0.2 + SHUTTLE_H + BALL * MAG_FULL + 0.5;

// 戻りレール: 仕分けシュートの出口から端末A のマガジンの真上まで
const returnEnd = {};
const RET_START_R = SORT_LEN + 8;                          // シュートの角（半径 81.8）の外（戻りレールが少し斜めでも当たらない）
for (const color of ['W', 'B']) {
  const a = (sortYaw + SORT_SIGN[color] * sortAngle) * deg;
  const S = [SORT_PIVOT[0] + RET_START_R * Math.cos(a), SORT_PIVOT[1] + RET_START_R * Math.sin(a), sortP1[2] - 1];
  const M = magXY(color);
  const dxy = norm([M[0] - S[0], M[1] - S[1], 0]);
  const REST = RAIL.t + (BALL / 2) * Math.tan(RETURN_LEAN * deg) + (BALL / 2) / Math.cos(RETURN_LEAN * deg);
  layout.parts.returnRest = REST;
  const Lxy = Math.hypot(M[0] - S[0], M[1] - S[1]) + REST;
  const slope = (S[2] - RETURN_END_FLOOR) / (Lxy - REST);
  layout.parts[`return${color}Slope`] = Math.atan(slope) / deg;
  const P1 = [S[0] + dxy[0] * Lxy, S[1] + dxy[1] * Lxy, S[2] - Lxy * slope];
  const f = rail(`Return${color}`, S, P1, {
    endWall: true, endWallH: 45, endWallLean: RETURN_LEAN, holes: (L) => [[L - REST - 13.5, L - REST + 13.5]],
    guard: { len: 150, h: 40 }, guardEnd: { len: 250, h: 40 },
  });
  returnEnd[color] = toWorld(f, [f.L - REST, 0, 0]);
}
// ブリッジの上面は戻りレールの一番低いところ（終端）の下面より 1 mm 下
const MAG_TOP = Math.min(...['W', 'B'].map((c) => layout.rails[`Return${c}`].P1[2])) - RAIL.t - 1.5 - 6;

// ===== stage 2: 階段式リフト =====
stage('2-lift');
const WALL_X0 = xs(0) - 1, WALL_X1 = LIFT.xEnd + 2, WALL_Z1 = LIFT.zTop + 40;
box('LiftFrame', [WALL_X0, WALL_Y, 60], [WALL_X1, WALL_Y + 3, WALL_Z1]);
joinBox('LiftFrame', 'LiftWallL', [WALL_X0, -WALL_Y - 3, 60], [WALL_X1, -WALL_Y, WALL_Z1]);
C('sketch.create', { plane: 'XZ', name: 'FixedPlatesSk' });
const fixedPlates = [];
for (let j = 0; j <= LIFT.K; j += 2) {
  const zl = LIFT.z0 + LIFT.rise * j, zh = zl + LIFT.tb, zb = zl - LIFT.fixedDepth;
  fixedPlates.push({ j, x: [xs(j), xe(j)], zLow: zl, zHigh: zh, zBottom: zb });
  C('sketch.line', { points: [[xs(j), zb], [xe(j), zb], [xe(j), zl], [xs(j), zh]].map(([x, z]) => [+x.toFixed(4), +(-z).toFixed(4)]), closed: true });
}
C('sketch.finish', {});
C('solid.extrude', { distance: RAIL.iw + 1, direction: 'symmetric', operation: 'join', targets: ['LiftFrame'], name: 'FixedPlates' });
// 入口: +Y の側板に、入力レールの溝の幅だけ開口（可動板 1 の上）。
// 半分だけ入ったボールが板と一緒に持ち上がっても開口の上端に挟まらないよう、ストロークの 6 割の高さまで開ける
cutBox('LiftFrame', 'EntryOpening', [ENTRY_X - RAIL.iw / 2, WALL_Y - 0.1, IN_END_Z - RAIL.t - 2], [ENTRY_X + RAIL.iw / 2, WALL_Y + 3.1, IN_END_Z + 60]);
// 可動板 1 のすぐ後ろ（-X 側）の端板。固定板 0 はもう使わない（ボールは可動板 1 に直接入る）ので、
// 入ってきたボールが跳ねて固定板 0 へ行かないようにふさぐ（櫛の歯 1 とは 1.5 mm あける）
joinBox('LiftFrame', 'LiftEndWall', [xs(1) - 4.5, -WALL_Y - 0.1, 140], [xs(1) - 1.5, WALL_Y + 0.1, IN_END_Z + 70]);
// 可動板 1 の奥（-Y 側）の側板に 3.5 mm の当て板。可動板 1 に乗ったボールの中心が y = +2 mm で止まるので、
// 列に押されて後ろに付く次のボールの中心は y ≥ 27 mm（歯の側面の 26 mm より外）になり、
// 上がってくる板の角に下からすくわれない（歯の鉛直な側面に触れるだけ）。櫛の歯 1 はその分 -Y 側を削る
// 当て板の上端は、可動板 1 が上で固定板 2 へボールを渡すときのボールの下端（約 247 mm）より低くする
// （高いと、当て板と固定板 2 の横の側板の間が 24.5 mm になり、渡るボールが挟まる）
const SHIM = 3.5;
joinBox('LiftFrame', 'EntryShim', [xs(1) - 0.5, -WALL_Y - 0.1, IN_END_Z - 25], [xe(1) + 0.5, -WALL_Y + SHIM, IN_END_Z + 34]);
const guidePins = [LIFT.x0 + 60, LIFT.x0 + 340].map((x) => [x, zCombBot(x) - 35]);
guidePins.forEach(([x, z], i) => cyl(`GuidePin${i + 1}`, [x, -WALL_Y - 3, z], [0, 1, 0], 4, 2 * WALL_Y + 6, 'join', ['LiftFrame']));
cyl('CrankBearingHole', [LIFT.crankX, -WALL_Y - 4, LIFT.crankZ], [0, 1, 0], 5.5, 5, 'cut', ['LiftFrame']);
const SENSOR_PLATE = LIFT.K / 2;
joinBox('LiftFrame', 'HeaderSensor', [xs(SENSOR_PLATE), -WALL_Y - 13, LIFT.z0 + 20 * SENSOR_PLATE + 2], [xe(SENSOR_PLATE), -WALL_Y - 3, LIFT.z0 + 20 * SENSOR_PLATE + 22]);
box('Motor', [LIFT.crankX - 20, -100, LIFT.crankZ - 20], [LIFT.crankX + 20, -60, LIFT.crankZ + 20]);
joinBox('Motor', 'MotorPost', [LIFT.crankX - 10, -90, 0], [LIFT.crankX + 10, -70, LIFT.crankZ - 20]);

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
cutBox('LiftComb', 'EntryNotch', [xs(1) - 1, -WALL_Y - 1, 0], [xe(1) + 1, -WALL_Y + SHIM + 0.5, 600]);
function combPlate(name, poly, slot) {
  C('sketch.create', { plane: 'XZ', name: `${name}Sk` });
  C('sketch.line', { points: poly.map(([x, z]) => [+x.toFixed(4), +(-z).toFixed(4)]), closed: true });
  C('sketch.slot.overall', { p0: [+slot[0][0].toFixed(4), +(-slot[0][1]).toFixed(4)], p1: [+slot[1][0].toFixed(4), +(-slot[1][1]).toFixed(4)], width: 8.6 });
  C('sketch.finish', {});
  C('solid.extrude', { distance: 8, start_offset: 4, operation: 'join', targets: ['LiftComb'], name });
}
{
  const X = LIFT.crankX;
  combPlate('Yoke', [[X - 40, LIFT.slotZ - 20], [X + 40, LIFT.slotZ - 20], [X + 40, zCombTop(X + 40) - 5], [X - 40, zCombTop(X - 40) - 5]],
    [[X - LIFT.r - 9.3, LIFT.slotZ], [X + LIFT.r + 9.3, LIFT.slotZ]]);
  guidePins.forEach(([x, z], i) => {
    const top = z + 4.3, bot = top - 8.6 - LIFT.stroke;
    combPlate(`Guide${i + 1}`, [[x - 20, bot - 10], [x + 20, bot - 10], [x + 20, zCombTop(x + 20) - 5], [x - 20, zCombTop(x - 20) - 5]], [[x, bot], [x, top]]);
  });
}
cyl('Crank', [LIFT.crankX, -12, LIFT.crankZ], [0, 1, 0], 30, 8);
cyl('CrankPin', [LIFT.crankX, -4, LIFT.slotZ], [0, 1, 0], 4, 16, 'join', ['Crank']);
cyl('CrankAxle', [LIFT.crankX, -60, LIFT.crankZ], [0, 1, 0], 5, 48, 'join', ['Crank']);
Object.assign(layout.lift, { fixedPlates, moving, sensorPlate: SENSOR_PLATE, crank: { center: [LIFT.crankX, 0, LIFT.crankZ], axis: [0, 1, 0], r: LIFT.r }, entry: [ENTRY_X, 0] });

// ===== stage 3: 端末A（長い版と同じ形を、落とし穴を原点にして作ってから回して置く） =====
stage('3-dispenser');
{
  // ローカル座標: 落とし穴が (0,0)、元のレールの向き +X、シャトルの軸 +Y、Z は世界と同じ
  const deckTop = DECK_TOP, deckBot = deckTop - 5;
  const X0 = -40, X1 = 50;                                  // 元の x 20..110 を落とし穴基準で
  const Y = [-190, 255];
  box('Dispenser', [X0, Y[0], deckBot], [X1, Y[1], deckTop]);
  cyl('DropHole', [0, 0, deckBot - 1], [0, 0, 1], 14, 7, 'cut', ['Dispenser']);
  joinBox('Dispenser', 'GuideBarA', [-30, Y[0], deckTop], [-25, Y[1], deckTop + 24]);
  joinBox('Dispenser', 'GuideBarB', [25, Y[0], deckTop], [30, Y[1], deckTop + 24]);
  const magBot = deckTop + 24.5, magTop = MAG_TOP;
  for (const c of ['W', 'B']) cyl(`Mag${c}`, [0, MAG_OFF[c], magBot], [0, 0, 1], 17, magTop - magBot + 1, 'join', ['Dispenser']);
  joinBox('Dispenser', 'Column1', [32, 120, deckTop], [48, 140, magTop + 6]);
  joinBox('Dispenser', 'Column2', [32, -140, deckTop], [48, -120, magTop + 6]);
  joinBox('Dispenser', 'Bridge', [-20, -140, magTop], [48, 140, magTop + 6]);
  for (const c of ['W', 'B']) cyl(`MagBore${c}`, [0, MAG_OFF[c], magBot - 0.1], [0, 0, 1], 14, magTop - magBot + 7, 'cut', ['Dispenser']);
  joinBox('Dispenser', 'Actuator', [-15, 190, deckTop], [15, 250, deckTop + 30]);
  for (const [x, y] of [[X0, Y[0]], [X1 - 10, Y[0]], [X0, Y[1] - 10], [X1 - 10, Y[1] - 10]]) joinBox('Dispenser', `DeckLeg${x}_${y}`, [x, y, 0], [x + 10, y + 10, deckBot]);
  box('Shuttle', [-24.5, -130, deckTop + 0.2], [24.5, 130, deckTop + 0.2 + SHUTTLE_H]);
  cyl('ShuttleHole', [0, 0, deckTop], [0, 0, 1], 14, 25, 'cut', ['Shuttle']);
  // 回して（-90°: 元の +X → -Y、元の +Y → +X）落とし穴の位置へ
  C('solid.move', { bodies: ['Dispenser', 'Shuttle'], axis: [0, 0, 1], angle: DISP_ROT, translate: [DROP[0], DROP[1], 0], name: 'DispenserPlace' });
  layout.parts.dispenser = {
    drop: [DROP[0], DROP[1], deckTop], deckTop, axis: shuttleAxis, offsets: MAG_OFF,
    magazines: { W: magXY('W'), B: magXY('B') }, shuttleTravel: 45, magBottom: magBot, magTop,
  };
}

// ===== stage 4: 捨て箱・脚・受信端末 =====
stage('4-misc');
{
  // ボールは振り分けシュートの先から勢いよく飛び出すので、シミュレーターで測った落下点（軸から 217 mm）に箱を置く
  const a = SW.DROP * deg, BIN_R = 217;
  const bc = [PIVOT[0] + BIN_R * Math.cos(a), BIN_R * Math.sin(a)];
  box('Bin', [bc[0] - 55, bc[1] - 55, 0], [bc[0] + 55, bc[1] + 55, 60]);
  cutBox('Bin', 'BinInside', [bc[0] - 52, bc[1] - 52, 3], [bc[0] + 52, bc[1] + 52, 61]);
  layout.parts.bin = { center: [bc[0], bc[1], 0] };
}
const legs = [];
const railLeg = (name, f, u) => {
  const p = toWorld(f, [u, 0, -RAIL.t]);
  legs.push(name);
  box(name, [p[0] - 6, p[1] - 6, 0], [p[0] + 6, p[1] + 6, p[2] - 1.0]);   // 傾いたレール（最大 6.3°）の下面に食い込まない高さ
};
railLeg('LegIn1', fIn, 120);
railLeg('LegExit', frame(exitP0, exitP1), 30);
cyl('SwingPost', [PIVOT[0], 0, 0], [0, 0, 1], 6, swingZ0 - RAIL.t - 0.6);
for (const [name, f] of Object.entries(catchRails)) railLeg(`Leg${name}`, f, f.L / 2);
for (const color of ['W', 'B']) {
  const r = layout.rails[`Return${color}`];
  railLeg(`LegRet${color}`, frame(r.P0, r.P1), r.L * 0.45);
}
{
  const s = layout.parts.sorter;
  cyl('SortPost', [s.pivot[0], s.pivot[1], 0], [0, 0, 1], 6, s.pivot[2] - 6 * tanSort - 1.2);
}
// 受信端末 B・C の箱（回収レールの +X 側、ボールが落ちる位置の横）
for (const [name, y] of [['B', landY], ['C', -landY]]) {
  const x0 = CATCH_X + RAIL.iw / 2 + RAIL.t + 2;
  box(`Terminal${name}`, [x0, y - 30, 0], [x0 + 60, y + 30, catchZLand + 20]);
  layout.parts[`terminal${name}`] = { center: [x0 + 30, y, catchZLand + 20] };
}

// ===== stage 5: コンポーネントと関節 =====
stage('5-assembly');
const comps = {
  Frame: ['RailIn', 'RailInRamp', 'RailExit', 'CatchB', 'CatchC', 'ReturnW', 'ReturnB', 'LiftFrame', 'Motor', 'Dispenser', 'Bin', 'SwingPost', 'SortPost', 'TerminalB', 'TerminalC', ...legs],
  Comb: ['LiftComb'], Crank: ['Crank'], Shuttle: ['Shuttle'], Swing: ['SwingChute'], Sorter: ['SortChute'],
};
for (const [name, bodies] of Object.entries(comps)) {
  C('component.create', { name, parent: 'root', activate: false });
  C('component.move_bodies', { bodies, component: name });
}
C('occurrence.ground', { occurrence: 'Frame:1', grounded: true });
const cr = layout.lift.crank.center;
C('joint.create', { type: 'revolute', name: 'CrankShaft', flip: true, quiet: true, a: { occurrence: 'Frame', point: cr, z: [0, 1, 0] }, b: { occurrence: 'Crank', point: cr, z: [0, 1, 0] } });
C('joint.create', { type: 'slider', name: 'CombLift', flip: true, quiet: true, limits: [[0, +LIFT.stroke.toFixed(3)]],
  a: { occurrence: 'Frame', point: [LIFT.crankX, 0, LIFT.slotZ], z: [0, 0, 1] }, b: { occurrence: 'Comb', point: [LIFT.crankX, 0, LIFT.slotZ], z: [0, 0, 1] } });
const pin = [LIFT.crankX, 8, LIFT.slotZ];
C('joint.create', { type: 'pin_slot', name: 'YokePin', flip: true, quiet: true,
  a: { occurrence: 'Comb', frame: { origin: pin, z: [0, 1, 0], x: [1, 0, 0] } }, b: { occurrence: 'Crank', frame: { origin: pin, z: [0, 1, 0], x: [1, 0, 0] } } });
const so = layout.parts.sorter;
C('joint.create', { type: 'revolute', name: 'SorterPivot', flip: true, quiet: true, limits: [[-so.angle, so.angle].map((v) => +v.toFixed(3))],
  a: { occurrence: 'Frame', point: r3(so.pivot), z: [0, 0, 1] }, b: { occurrence: 'Sorter', point: r3(so.pivot), z: [0, 0, 1] } });
const dp = layout.parts.dispenser;
C('joint.create', { type: 'slider', name: 'ShuttleSlide', flip: true, quiet: true, limits: [[-45, 45]],
  a: { occurrence: 'Frame', point: r3(dp.drop), z: shuttleAxis }, b: { occurrence: 'Shuttle', point: r3(dp.drop), z: shuttleAxis } });
const sw = layout.parts.swing;
C('joint.create', { type: 'revolute', name: 'SwingPivot', flip: true, quiet: true, limits: [[+sw.DROP.toFixed(3), +sw.B.toFixed(3)]],
  a: { occurrence: 'Frame', point: r3(sw.pivot), z: [0, 0, 1] }, b: { occurrence: 'Swing', point: r3(sw.pivot), z: [0, 0, 1] } });

for (const [name, cmds] of Object.entries(stages)) {
  writeFileSync(join(OUT, `stage-${name}.json`), JSON.stringify({ commands: cmds }, null, 1));
  console.log(name, cmds.length, 'commands');
}
writeFileSync('src/layout.json', JSON.stringify(layout, (k, v) => (typeof v === 'number' ? +v.toFixed(4) : v), 1));
console.log(JSON.stringify({
  liftTop: LIFT.zTop, swingOut: +swingP1[2].toFixed(1), catchZLand: +catchZLand.toFixed(1), sortZ0: +sortZ0.toFixed(1),
  deckTop: +DECK_TOP.toFixed(1), returnEnd: +RETURN_END_FLOOR.toFixed(1), slopes: [layout.parts.returnWSlope, layout.parts.returnBSlope].map((v) => +v.toFixed(2)),
  mags: [magXY('W'), magXY('B')], crankZ: +LIFT.crankZ.toFixed(1), slotZ: +LIFT.slotZ.toFixed(1), pins: guidePins,
}));
