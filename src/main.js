// インターネット物理モデル（コンパクト版）: SolidCraft で設計した機械（assets/machine.glb）を
// そのまま当たり判定に使い、動く部品を CAD の関節どおりに動かす。
// 単位: cm、Z が上（CAD と同じ向き）。寸法は src/layout.json（mm）から読む。
//
// 流れ: 端末A のシャトル → 入力レール（待ち行列）→ 階段式リフト（ルーター）→ 振り分けシュート
//       → 端末B / 端末C の受信レール（または捨て箱）→ 穴から色仕分けシュート → 白・黒の戻りレール → 端末A
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { CSS2DRenderer, CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import RAPIER from 'rapier';
import {
  addrOf, makePacketBits, bitKind, formatBits, formatByte, Framer, ReliableReceiver,
  ADDR_BITS, PACKET_BITS, SEQ_MOD,
} from './codec.js';

await RAPIER.init();
const layout = await (await fetch('src/layout.json')).json();
const cm = (v) => v / 10;
const V = (a) => new THREE.Vector3(cm(a[0]), cm(a[1]), cm(a[2] ?? 0));
const D = (a) => new THREE.Vector3(a[0], a[1], a[2]).normalize();

// ---------- 定数 ----------
const R = cm(layout.ball) / 2;          // ボール半径 1.25 cm
const STEP = 1 / 240;
const G = 981;                           // cm/s²
const LIFT = layout.lift;
const CRANK_R = cm(LIFT.r);
const DISP = layout.parts.dispenser;
const DROP = V(DISP.drop);               // デッキ上面の落とし穴
const SHUTTLE_AXIS = D(DISP.axis);
const SHUTTLE_OFF = { W: cm(DISP.offsets.W), B: cm(DISP.offsets.B) };   // シャトルの軸に沿ったマガジンの位置
const MAG_XY = { W: V(DISP.magazines.W), B: V(DISP.magazines.B) };
const MAG_TOP = cm(DISP.magTop);
const SWING = layout.parts.swing;
const SORT = layout.parts.sorter;
const BIN = V(layout.parts.bin.center);
const SENSOR = LIFT.fixedPlates.find((p) => p.j === LIFT.sensorPlate);
const ACK_DELAY = 2.0;

const settings = { liftSpeed: 1, speed: 2, buffer: 5, loss: 0, reliable: true, window: 4, rto: 90 };

// レール（局所座標: u=流れ, v=横, w=上）
const rails = Object.fromEntries(Object.entries(layout.rails).map(([name, r]) => {
  const P0 = V(r.P0), d = D(r.d), v = D(r.v), w = D(r.w);
  return [name, { name, P0, d, v, w, L: cm(r.L), local: (p) => { const q = p.clone().sub(P0); return [q.dot(d), q.dot(v), q.dot(w)]; } }];
}));
const onRail = (name, p, uMin = -1, uMax = Infinity) => {
  const [u, v, w] = rails[name].local(p);
  return u > uMin && u < Math.min(uMax, rails[name].L + 1) && Math.abs(v) < 1.6 && w > -0.5 && w < 4;
};

// ---------- 描画 ----------
const app = document.getElementById('app');
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
app.appendChild(renderer.domElement);
const labelRenderer = new CSS2DRenderer();
labelRenderer.setSize(innerWidth, innerHeight);
Object.assign(labelRenderer.domElement.style, { position: 'absolute', top: '0', left: '0', pointerEvents: 'none' });
app.appendChild(labelRenderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0xe9edf1);
const camera = new THREE.PerspectiveCamera(40, innerWidth / innerHeight, 1, 2000);
camera.up.set(0, 0, 1);
camera.position.set(-35, -150, 120);
const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(28, 14, 24);
controls.enableDamping = true;
controls.update();

scene.add(new THREE.HemisphereLight(0xffffff, 0xb8c2cc, 1.1));
const sun = new THREE.DirectionalLight(0xffffff, 1.5);
sun.position.set(0, -60, 160);
sun.target.position.set(35, 15, 0);
scene.add(sun.target);
sun.castShadow = true;
sun.shadow.mapSize.set(4096, 4096);
Object.assign(sun.shadow.camera, { left: -80, right: 80, top: 80, bottom: -80, near: 10, far: 400 });
scene.add(sun);
const ground = new THREE.Mesh(new THREE.PlaneGeometry(300, 240), new THREE.MeshStandardMaterial({ color: 0xdfe4e9, roughness: 1 }));
ground.position.set(35, 15, -0.01);
ground.receiveShadow = true;
scene.add(ground);

const mats = {
  frame: new THREE.MeshStandardMaterial({ color: 0xc3cbd3, roughness: 0.45, metalness: 0.35 }),
  rail: new THREE.MeshStandardMaterial({ color: 0xd2d8de, roughness: 0.35, metalness: 0.4 }),
  acrylic: new THREE.MeshStandardMaterial({ color: 0xbfd6ea, roughness: 0.1, transparent: true, opacity: 0.28, depthWrite: false }),
  comb: new THREE.MeshStandardMaterial({ color: 0x2a6fdb, roughness: 0.4 }),
  crank: new THREE.MeshStandardMaterial({ color: 0x555d66, roughness: 0.4, metalness: 0.6 }),
  shuttle: new THREE.MeshStandardMaterial({ color: 0xe39b2d, roughness: 0.4 }),
  bin: new THREE.MeshStandardMaterial({ color: 0xc62828, roughness: 0.5, transparent: true, opacity: 0.75 }),
  swing: new THREE.MeshStandardMaterial({ color: 0x2e7d32, roughness: 0.4 }),
  sorter: new THREE.MeshStandardMaterial({ color: 0x7b1fa2, roughness: 0.4 }),
  terminal: new THREE.MeshStandardMaterial({ color: 0xfafbfc, roughness: 0.6 }),
  dispenser: new THREE.MeshStandardMaterial({ color: 0xe6eaee, roughness: 0.5, transparent: true, opacity: 0.85 }),
  cable: new THREE.MeshStandardMaterial({ color: 0x9fbfa2, roughness: 0.6 }),
  ack: new THREE.MeshStandardMaterial({ color: 0x43a047, emissive: 0x2e7d32, emissiveIntensity: 0.8 }),
  data0: new THREE.MeshStandardMaterial({ color: 0xf6f6f6, roughness: 0.25 }),
  data1: new THREE.MeshStandardMaterial({ color: 0x151515, roughness: 0.2, metalness: 0.1 }),
  addr0: new THREE.MeshStandardMaterial({ color: 0x9cc2ff, roughness: 0.25 }),
  addr1: new THREE.MeshStandardMaterial({ color: 0x123a8a, roughness: 0.2, metalness: 0.1 }),
  seq0: new THREE.MeshStandardMaterial({ color: 0xffd29c, roughness: 0.25 }),
  seq1: new THREE.MeshStandardMaterial({ color: 0x8a4a00, roughness: 0.2, metalness: 0.1 }),
};
const ballGeo = new THREE.SphereGeometry(R, 20, 14);
let tintHeader = true;
const ballMaterial = (b) => mats[`${tintHeader && b.kind ? b.kind : 'data'}${b.bit}`];

function addLabel(text, pos, cls = '', parent = scene) {
  const div = document.createElement('div');
  div.className = `label ${cls}`;
  div.textContent = text;
  const obj = new CSS2DObject(div);
  obj.position.copy(pos);
  parent.add(obj);
  return obj;
}

// ---------- 物理 ----------
const world = new RAPIER.World({ x: 0, y: 0, z: -G });
world.timestep = STEP;

// ---------- CAD モデルの読み込み ----------
const gltf = await new GLTFLoader().loadAsync('assets/machine.glb');
const model = gltf.scene;
model.children[0].quaternion.identity(); // glTF の Y 上 → CAD の Z 上のまま使う
model.scale.setScalar(100);              // m → cm
scene.add(model);
model.updateMatrixWorld(true);

// three.js はノード名の ":" を取り除く（"Frame:1" → "Frame1"）
const COMPONENT_RE = /^(Frame|Comb|Crank|Shuttle|Swing|Sorter):?\d+$/;
const componentOf = (o) => { while (o && !COMPONENT_RE.test(o.name)) o = o.parent; return o; };
const nodes = {};
const meshMat = (name) => ({
  LiftFrame: mats.acrylic, Dispenser: mats.dispenser, TerminalB: mats.terminal, TerminalC: mats.terminal,
  LiftComb: mats.comb, Crank: mats.crank, Shuttle: mats.shuttle, SwingChute: mats.swing, SortChute: mats.sorter, Bin: mats.bin,
}[name] || (/^(Rail|Catch|Return)/.test(name) ? mats.rail : mats.frame));

function trimeshOf(mesh) {
  const g = mesh.geometry.clone().applyMatrix4(mesh.matrixWorld);
  const pos = g.attributes.position.array;
  const idx = g.index ? new Uint32Array(g.index.array) : new Uint32Array([...Array(pos.length / 3).keys()]);
  return RAPIER.ColliderDesc.trimesh(new Float32Array(pos), idx);
}

const frameBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
// 床（機械から外れたボールを止める）
world.createCollider(RAPIER.ColliderDesc.cuboid(200, 200, 1).setTranslation(35, 15, -1).setFriction(0.6), frameBody);
const movers = {}; // Comb / Shuttle / Swing / Sorter → 運動学的な剛体
model.traverse((o) => {
  if (!o.isMesh) return;
  const comp = componentOf(o).name.match(COMPONENT_RE)[1];
  nodes[comp] = componentOf(o);
  o.material = meshMat(o.name);
  o.castShadow = o.material !== mats.acrylic;
  o.receiveShadow = true;
  if (comp === 'Crank') return; // ボールに触れないので見た目だけ
  let body = frameBody;
  if (comp !== 'Frame') {
    body = movers[comp] ??= world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased());
  }
  world.createCollider(trimeshOf(o).setFriction(0.35).setRestitution(0.05), body);
});

// 動く部品の姿勢: 静止姿勢（CAD の位置）からの回転 q（pivot まわり）と平行移動 t
const tmpQ = new THREE.Quaternion();
function poseMover(name, { q = new THREE.Quaternion(), pivot = new THREE.Vector3(), t = new THREE.Vector3() }) {
  const pos = pivot.clone().sub(pivot.clone().applyQuaternion(q)).add(t); // P - qP + t
  movers[name]?.setNextKinematicTranslation(pos);
  movers[name]?.setNextKinematicRotation({ x: q.x, y: q.y, z: q.z, w: q.w });
  setNodePose(nodes[name], pos, q);
}
// 部品のノードは親の倍率（glTF の mm→m と m→cm）の下にあるので、cm を親の単位に直して置く
function setNodePose(n, pos, q) {
  if (!n) return;
  const s = n.parent.getWorldScale(new THREE.Vector3()).x;
  n.position.copy(pos).multiplyScalar(1 / s);
  n.quaternion.copy(q);
}

// ---------- ラベルと ACK の戻り線 ----------
const liftMid = new THREE.Vector3(cm(LIFT.x0 + 200), 0, cm(LIFT.z0 + 160));
addLabel('端末A（送信）', new THREE.Vector3(DROP.x, DROP.y, MAG_TOP + 5));
addLabel('入力レール（待ち行列）', rails.RailIn.P0.clone().lerp(V(layout.rails.RailIn.P1), 0.55).add(new THREE.Vector3(0, 0, 4)));
addLabel('階段式リフト（ルーター）', liftMid.clone().add(new THREE.Vector3(0, 0, 26)), 'router');
const routerLabel = addLabel('宛先を待っています', liftMid.clone().add(new THREE.Vector3(0, 0, 21.5))).element;
addLabel('宛先センサー', new THREE.Vector3(cm(SENSOR.x[0]), -3, cm(SENSOR.zLow) + 4));
addLabel('振り分けシュート', V(SWING.pivot).add(new THREE.Vector3(2, -4, 4)));
addLabel('捨て箱', BIN.clone().add(new THREE.Vector3(-2, -2, 9)), 'gate');
addLabel('色仕分け', V(SORT.pivot).add(new THREE.Vector3(-6, 3, -4)));
const terminals = {};
const termA = new THREE.Vector3(DROP.x - 7, DROP.y + 4, 0.3);
for (const name of ['B', 'C']) {
  const c = V(layout.parts[`terminal${name}`].center);
  addLabel(`端末${name}（アドレス ${name === 'B' ? '01' : '10'}）`, c.clone().add(new THREE.Vector3(6, name === 'B' ? 3 : -3, name === 'B' ? 10 : 2)));
  const pts = name === 'B'
    ? [[c.x + 3, c.y + 3], [c.x + 8, 25], [55, 52], [20, 52], [termA.x, termA.y + 6]]
    : [[c.x + 3, c.y - 3], [c.x + 8, -25], [20, -26], [-4, 0], [-6, 30], [termA.x, termA.y]];
  const curve = new THREE.CatmullRomCurve3(pts.map(([x, y]) => new THREE.Vector3(x, y, 0.3)));
  scene.add(new THREE.Mesh(new THREE.TubeGeometry(curve, 160, 0.3, 6), mats.cable));
  terminals[name] = { framer: new Framer(), rr: new ReliableReceiver(), curve };
}
addLabel('ACK の戻り線（簡略化）', terminals.C.curve.getPointAt(0.45).add(new THREE.Vector3(0, 0, 3)), 'ack');

// ---------- 状態 ----------
let balls = [];
let simTime = 0;
const stats = { lost: 0, dropOverflow: 0, dropNoise: 0, retx: 0, rtt: null, misroute: 0, sortError: 0 };
const newSender = () => ({ waiting: [], nextSeq: 0, inflight: new Map() });
// 混雑ウィンドウ（TCP の AIMD を簡単にしたもの）。端末A は 1 本の回線で B と C の両方へ送るので、窓は 1 つを共有する。
// ACK が届くたびに +1（上限はウィンドウの設定値）、タイムアウトしたら半分。
// ルーターが混雑で捨て始めると送る量が減り、待ち行列が空くとまた増える
const cc = { cwnd: 1 };
const senders = { B: newSender(), C: newSender() };
const emitQueue = [];
let emitting = null;
let packetCounter = 0;
let acks = [];
const crank = { theta: 0 };
const disp = { state: 'idle', s: 0, timer: 0, ball: null };
const router = { readCount: 0, header: [], dest: null, route: null };
let swingQueue = [];
const swing = { angle: 0 };
const sorter = { angle: SORT.W, target: SORT.W, log: [] };

// ---------- ボール ----------
function spawnBall(item, pos) {
  const body = world.createRigidBody(
    RAPIER.RigidBodyDesc.dynamic().setTranslation(pos.x, pos.y, pos.z)
      .setLinearDamping(0.02).setAngularDamping(0.02).setCcdEnabled(true)
      // 下のボールが抜けたときに眠ったまま宙に残らないよう、眠らせない
      .setCanSleep(false),
  );
  const collider = world.createCollider(RAPIER.ColliderDesc.ball(R).setFriction(0.35).setRestitution(0.05).setDensity(7.8), body);
  const b = { ...item, body, collider, pos: pos.clone(), state: 'mag' };
  b.mesh = new THREE.Mesh(ballGeo, ballMaterial(b));
  b.mesh.castShadow = true;
  scene.add(b.mesh);
  balls.push(b);
  return b;
}
function removeBall(b) {
  if (b.state === 'gone') return;
  world.removeRigidBody(b.body);
  scene.remove(b.mesh);
  b.state = 'gone';
}
function placeBall(b, p) {
  b.body.setTranslation(p, true);
  b.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
  b.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
  b.pos.copy(p);
}

// ---------- ボールの循環（閉じた系: 白・黒 各 18 個） ----------
// 戻りレールは約 55〜60 cm。マガジン 4 個＋レール上 14 個で、レールの入口側に余裕を残す
const BALLS_PER_COLOR = 18;
const returnRail = { W: rails.ReturnW, B: rails.ReturnB };
const railPoint = (r, u) => r.P0.clone().addScaledVector(r.d, u).addScaledVector(r.w, R + 0.05);
// 戻りレールの終端（マガジンへの穴）から後ろへ並べて置く
function stockBalls() {
  for (const color of ['W', 'B']) {
    const r = returnRail[color];
    for (let i = 0; i < BALLS_PER_COLOR; i++) {
      const b = spawnBall({ color, bit: color === 'B' ? 1 : 0, kind: 'data' }, new THREE.Vector3());
      b.state = 'return';
      // 1 個目は終端の傾いた壁に当たって止まる位置 = マガジンの真上
      placeBall(b, railPoint(r, Math.max(2, r.L - cm(layout.parts.returnRest) - 0.05 - i * (2 * R + 0.05))));
    }
  }
}
// マガジンに入ったボールは、次に使えるようにパケットの情報を消す
function clearPacketInfo(b) {
  for (const k of ['index', 'packetId', 'dest', 'seq', 'route', 'read', 'received', 'sortPending', 'sortCounted', 'binAt']) delete b[k];
  b.kind = 'data';
  b.mesh.material = ballMaterial(b);
}
function magazineLogic() {
  for (const b of balls) {
    if (b.state === 'mag' || b.state === 'gone') continue;
    for (const color of ['W', 'B']) {
      const m = MAG_XY[color];
      if (Math.abs(b.pos.x - m.x) < 1.2 && Math.abs(b.pos.y - m.y) < 1.2 && b.pos.z < MAG_TOP + 0.5 && b.pos.z > DROP.z) {
        // （仕分けシュートで数えたものは数え直さない）
        if (b.color !== color && !b.sortCounted) { stats.sortError++; (stats.sortAt ??= []).push(`mag ${b.color}→${color} from ${b.state} t=${simTime.toFixed(1)}`); }
        b.state = 'mag';
        clearPacketInfo(b);
      }
    }
  }
}
// 捨て箱のボールを係員が戻す（色ごとに戻りレールの入口側の空いている場所へ）
function returnBinBalls(color, minAge = 0) {
  let moved = 0;
  for (const c of color ? [color] : ['W', 'B']) {
    const r = returnRail[c];
    const inBin = balls.filter((b) => b.state === 'dropped' && b.color === c && simTime - (b.binAt ?? 0) >= minAge);
    for (let k = 0; k < 30 && inBin.length; k++) {
      const p = railPoint(r, 6 + 2.6 * k);
      if (k * 2.6 + 6 > r.L - 10) break;
      // 重ねて置くと弾け飛ぶので、ほかのボールがいない場所にだけ置く
      if (balls.some((o) => o.state !== 'gone' && o.pos.distanceTo(p) < 2 * R + 0.1)) continue;
      const b = inBin.shift();
      b.state = 'return';
      clearPacketInfo(b);
      placeBall(b, p);
      moved++;
    }
  }
  if (moved) log(`<span class="warn">係員が捨て箱のボール ${moved} 個を戻りレールに戻しました</span>`);
  return moved;
}

// ---------- 端末A: パケットを作ってシャトルで 1 個ずつ落とす ----------
const cwndNow = () => Math.min(settings.window, Math.floor(cc.cwnd));
// 回線に出ている（送信待ち・送信中・ACK 待ちの）パケットの数。タイムアウトしたものは数えない
const inNetwork = () => Object.values(senders).reduce((n, s) => n + [...s.inflight.values()].filter((e) => e.state !== 'lost').length, 0);
let rrNext = 'B'; // B と C に交互に送る
function senderPump() {
  if (!settings.reliable) {
    for (const [dest, s] of Object.entries(senders)) {
      while (s.waiting.length) {
        const seq = s.nextSeq;
        s.nextSeq = (s.nextSeq + 1) % SEQ_MOD;
        emitQueue.push({ dest, seq, byte: s.waiting.shift(), retx: false });
      }
    }
  } else {
    // タイムアウト: 窓を半分にし、そのパケットは「失われた」として再送を待つ
    for (const [dest, s] of Object.entries(senders)) {
      for (const [seq, e] of s.inflight) {
        if (e.state === 'sent' && simTime - e.sentAt > settings.rto) {
          e.state = 'lost';
          e.retries++;
          stats.retx++;
          cc.cwnd = Math.max(1, cc.cwnd / 2);
          log(`<span class="warn">⏱ タイムアウト 順番号${seq} ${formatByte(e.byte)}（端末${dest}宛）→ 窓 ${cwndNow()}、再送します</span>`);
        }
      }
    }
    // 窓に空きがある間だけ送る。再送を先に、次に新しいデータを B・C 交互に
    while (inNetwork() < cwndNow()) {
      let lost = null;
      for (const [dest, s] of Object.entries(senders)) {
        for (const [seq, e] of s.inflight) if (e.state === 'lost' && (!lost || e.sentAt < lost.e.sentAt)) lost = { dest, seq, e };
      }
      if (lost) {
        lost.e.state = 'queued';
        const at = emitQueue.findIndex((p) => !p.retx);
        emitQueue.splice(at < 0 ? emitQueue.length : at, 0, { dest: lost.dest, seq: lost.seq, byte: lost.e.byte, retx: true });
        continue;
      }
      // 選択的再送の順番号（16 通り）を使い回すので、宛先ごとに出しておけるのは 8 個まで
      const order = rrNext === 'B' ? ['B', 'C'] : ['C', 'B'];
      const dest = order.find((d) => senders[d].waiting.length && senders[d].inflight.size < Math.min(settings.window, SEQ_MOD / 2));
      if (!dest) break;
      rrNext = dest === 'B' ? 'C' : 'B';
      const s = senders[dest];
      const byte = s.waiting.shift();
      const seq = s.nextSeq;
      s.nextSeq = (s.nextSeq + 1) % SEQ_MOD;
      s.inflight.set(seq, { byte, state: 'queued', sentAt: null, retries: 0 });
      emitQueue.push({ dest, seq, byte, retx: false });
    }
  }
  if (!emitting && emitQueue.length) {
    const pkt = emitQueue.shift();
    emitting = { pkt, bits: makePacketBits(pkt.dest, pkt.seq, pkt.byte), idx: 0, id: ++packetCounter };
  }
}

const landing = (() => {
  const r = rails.RailIn;
  const u = r.local(DROP)[0];
  return railPoint(r, u);
})();
const SHUTTLE_SPEED = 40; // cm/s
function moveShuttle(target, dt) {
  // 目標の手前で減速する（落とし穴の上で横向きの速さが残っていると、落ちたボールがレールから跳ね出る）
  const speed = Math.min(SHUTTLE_SPEED, 2 + 12 * Math.abs(target - disp.s));
  const step = speed * dt;
  disp.s += Math.max(-step, Math.min(step, target - disp.s));
  return Math.abs(disp.s - target) < 1e-6;
}
function dispenser(dt) {
  if (disp.state === 'idle') {
    // 入力レールが落とし穴の下まで詰まっていたら待つ（端末A への背圧）
    if (emitting && !balls.some((b) => b.state === 'line' && b.pos.distanceTo(landing) < 3.2)) {
      disp.bit = emitting.bits[emitting.idx];
      disp.state = 'fill';
      disp.timer = 0;
    }
  } else if (disp.state === 'fill') {
    const target = disp.bit ? SHUTTLE_OFF.B : SHUTTLE_OFF.W;
    if (moveShuttle(target, dt)) {
      disp.timer += dt;
      // シャトルの穴に落ちたボールを探す
      const hole = DROP.clone().addScaledVector(SHUTTLE_AXIS, target);
      const inHole = balls.find((b) => b.state === 'mag' && Math.hypot(b.pos.x - hole.x, b.pos.y - hole.y) < 0.6 && b.pos.z < DROP.z + R + 0.6);
      if (inHole && disp.timer > 0.06) { disp.ball = inHole; disp.state = 'deliver'; }
      // その色のボールが全部出払っていたら、捨て箱のボールを戻してもらう
      else if (!inHole && disp.timer > 8) { disp.timer = 0; returnBinBalls(disp.bit ? 'B' : 'W'); }
    }
  } else if (disp.state === 'deliver') {
    moveShuttle(0, dt);
    const b = disp.ball;
    if (b.state === 'gone') { disp.state = 'idle'; return; }
    if (b.pos.z < DROP.z - 1.2) { // デッキの穴を抜けてレールへ
      const { pkt, bits, idx, id } = emitting;
      Object.assign(b, { state: 'line', kind: bitKind(idx), index: idx, packetId: id, dest: pkt.dest, seq: pkt.seq });
      b.mesh.material = ballMaterial(b);
      const e = settings.reliable ? senders[pkt.dest].inflight.get(pkt.seq) : null;
      if (idx === 0) {
        if (e) { e.state = 'sending'; e.sentAt = simTime; }
        log(`${formatBits(bits)} ${formatByte(pkt.byte)} ${pkt.retx ? '<span class="warn">再送</span>' : '送信'} → 端末${pkt.dest}`);
      }
      if (++emitting.idx === bits.length) {
        if (e && e.state === 'sending') e.state = 'sent';
        emitting = null;
      }
      disp.ball = null;
      disp.state = 'idle';
    }
  }
}

// ---------- ルーター: センサーで宛先を読み、混雑していればパケットを捨てる ----------
// 待ち行列 = 入力レールでリフトを待っているボール（読んでいるパケット自身のボールは数えない）
const queueOf = (packetId) => balls.filter((o) => o.state === 'line' && o.packetId !== packetId && (onRail('RailIn', o.pos) || onRail('RailInRamp', o.pos))).length;
function sensorLogic() {
  const x0 = cm(SENSOR.x[0]) - 0.5, x1 = cm(SENSOR.x[1]) + 0.1, z0 = cm(SENSOR.zLow) + R - 0.4;
  for (const b of balls) {
    if (b.state !== 'line' || b.read || b.pos.x < x0 || b.pos.x > x1 || b.pos.z < z0 || b.pos.z > z0 + 1.5) continue;
    b.read = true;
    const i = router.readCount++ % PACKET_BITS;
    if (i === 0) { router.header = [b]; router.dest = null; router.route = null; routerLabel.textContent = `宛先を読み取り中: ${b.bit}…`; }
    else if (i < ADDR_BITS) router.header.push(b);
    if (i === ADDR_BITS - 1) {
      const bits = router.header.map((h) => h.bit);
      router.dest = addrOf(bits);
      // 宛先が読めたところで、混雑（待ち行列が長い）かノイズならこのパケットを捨てる
      const queued = queueOf(b.packetId);
      let reason = null;
      if (queued >= settings.buffer) reason = 'overflow';
      else if (Math.random() < settings.loss || !router.dest) reason = 'noise'; // 宛先が読めない（壊れた）パケットも捨てる
      router.route = reason ? 'DROP' : router.dest;
      router.header.forEach((h) => { h.route = router.route; });
      if (reason) {
        stats[reason === 'overflow' ? 'dropOverflow' : 'dropNoise']++;
        routerLabel.textContent = `宛先 ${bits.join('')} → 捨てる（${reason === 'overflow' ? '混雑' : 'ノイズ'}）`;
        log(`<span class="bad">✖ 破棄（${reason === 'overflow' ? `混雑: 待ち ${queued} 個` : 'ノイズ'}） 順番号${b.seq}（端末${b.dest}宛）</span>`);
      } else routerLabel.textContent = `宛先 ${bits.join('')} → 端末${router.dest ?? '?'}`;
    } else if (i >= ADDR_BITS) b.route = router.route;
    swingQueue.push(b);
  }
}
const pivot = V(SWING.pivot);
const swingOutR = cm(SWING.length);
const swingAngleOf = { B: SWING.B, C: SWING.C, DROP: SWING.DROP };
// °/s（捨てる向きまで 64° で 0.18 秒）。前のボールが先端から完全に離れてから回すので、速くても弾き飛ばさない。
// リフト 1 回転（1 秒）の間に「前のボールが抜ける（約 0.55 秒）＋回す」が収まる必要があるので、リフトは 1 回転/秒まで
const SWING_SPEED = 360;
function swingLogic(dt) {
  swingQueue = swingQueue.filter((b) => b.state === 'line' && !(Math.hypot(b.pos.x - pivot.x, b.pos.y - pivot.y) > swingOutR + 0.8 && b.pos.x > pivot.x));
  // シュートの途中（軸から 3 cm より先）にボールが乗っている間は、新しく回し始めない。
  // 回し始めたら最後まで回す（途中で止めると、軸の近くまで来たボールが中途半端な角度のシュートに挟まる）
  if (swing.target === undefined || swing.angle === swing.target) {
    const occupied = balls.some((b) => {
      // 先端から出ていくボールが先端から完全に離れて落ち始めるまで（半径 +2.5 cm、軸より 4 cm 下）は乗っているとみなす
      if (b.state !== 'line' || b.pos.z < pivot.z - 4) return false;
      const r = Math.hypot(b.pos.x - pivot.x, b.pos.y - pivot.y);
      return b.pos.x > pivot.x - 1.5 && r > 3 && r < swingOutR + 2.5;
    });
    const next = swingQueue[0];
    if (next?.route && !occupied) swing.target = swingAngleOf[next.route] ?? SWING.B;
  }
  if (swing.target !== undefined) {
    const step = SWING_SPEED * dt, diff = swing.target - swing.angle;
    swing.angle = Math.abs(diff) <= step ? swing.target : swing.angle + Math.sign(diff) * step;
  }
}

// ---------- 受信 ----------
// 受信レールに落ちた場所で読む（+Y 側 = 端末B、-Y 側 = 端末C）。ボールはそのまま穴から色仕分けへ流れていく
// デバッグ: パケットごとに、ボールがどこへ行ったかを数える
const trace = new Map();
const traceOf = (b, where) => {
  const t = trace.get(b.packetId) ?? trace.set(b.packetId, { dest: b.dest, route: b.route, B: 0, C: 0, bin: 0, idx: [] }).get(b.packetId);
  t[where]++; t.idx.push(`${where}${b.index}@${simTime.toFixed(1)}`);
};
function receive(b, name) {
  traceOf(b, name);
  const term = terminals[name];
  b.state = 'return';
  b.received = true;
  if (b.route && b.route !== name) stats.misroute++;
  const pkt = term.framer.push(b.bit);
  if (!pkt) return;
  const r = term.rr.accept(pkt.seq, pkt.byte, settings.reliable);
  log(`${formatBits(pkt.bits)} ${formatByte(pkt.byte)} <span class="ok">到着</span> 端末${name}${r.dup ? ' <span class="warn">（重複・捨てる）</span>' : ''}`);
  if (settings.reliable) sendAck(name, pkt.seq);
}
function sendAck(from, seq) {
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(1.0, 14, 10), mats.ack);
  addLabel(`ACK ${seq}`, new THREE.Vector3(0, 0, 3), 'ack', mesh);
  scene.add(mesh);
  acks.push({ mesh, curve: terminals[from].curve, t: 0, dest: from, seq });
}
function onAck(dest, seq) {
  const s = senders[dest];
  const e = s.inflight.get(seq);
  if (!e) return;
  if (e.retries === 0 && e.sentAt !== null) stats.rtt = simTime - e.sentAt;
  s.inflight.delete(seq);
  cc.cwnd = Math.min(settings.window, cc.cwnd + 1);
  const i = emitQueue.findIndex((p) => p.dest === dest && p.seq === seq);
  if (i >= 0) emitQueue.splice(i, 1);
}

// ---------- 色仕分け ----------
// 受信レールの穴へ次に落ちるボールの色に、仕分けシュートを向ける。
// シュートに別の色のボールが残っている間は回さない。
const sortPivot = V(SORT.pivot);
const catchHole = V(layout.parts.catch.hole);   // V 字の受信レールの真ん中のすき間（床の高さ）
const catchRails = { B: rails.CatchB, C: rails.CatchC };
function sorterLogic(dt) {
  for (const b of balls) {
    if (b.state !== 'return') continue;
    // 中心がすき間の床の高さより下に入ったら、もう落ちている = 仕分け中
    if (!b.sortPending && b.received && b.pos.z < catchHole.z - 0.3 && Math.hypot(b.pos.x - catchHole.x, b.pos.y - catchHole.y) < 4) {
      b.sortPending = true; b.pendingAt = simTime;
    }
    if (!b.sortPending) continue;
    for (const color of ['W', 'B']) {
      if (onRail(`Return${color}`, b.pos, 0, 25)) {
        b.sortPending = false;
        b.received = false;
        if (b.color !== color) {
          b.sortCounted = true;
          stats.sortError++; (stats.sortAt ??= []).push(`${b.color}→${color} angle=${sorter.angle.toFixed(1)} t=${simTime.toFixed(2)} pendingSince=${b.pendingAt?.toFixed(2)} | ${sorter.log.slice(-4).join(' ; ')}`);
        }
      }
    }
  }
  // 次にすき間へ来るボール = 受信レール（B・C どちらか）の上で、すき間に一番近いボール
  let next = null, best = Infinity;
  for (const b of balls) {
    if (b.state !== 'return' || !b.received || b.sortPending) continue;
    const d = Math.hypot(b.pos.x - catchHole.x, b.pos.y - catchHole.y);
    if (d < best) { best = d; next = b; }
  }
  const inChute = balls.filter((b) => b.sortPending && b.state === 'return');
  if (next && inChute.every((b) => b.color === next.color) && sorter.target !== SORT[next.color]) {
    sorter.target = SORT[next.color];
    sorter.log.push(`${simTime.toFixed(2)} →${next.color} d=${best.toFixed(1)} chute=${inChute.map((b) => b.color).join('')}`);
    if (sorter.log.length > 30) sorter.log.shift();
  }
  const step = 240 * dt;
  sorter.angle += Math.max(-step, Math.min(step, sorter.target - sorter.angle));
}

// ---------- 1 ステップ ----------
const crankCenter = V(LIFT.crank.center);
const zAxis = new THREE.Vector3(0, 0, 1), yAxis = new THREE.Vector3(0, 1, 0);
function tick(dt) {
  simTime += dt;
  senderPump();
  dispenser(dt);
  sensorLogic();
  swingLogic(dt);
  sorterLogic(dt);

  // 機械を動かす（CAD の関節どおり）
  crank.theta += 2 * Math.PI * settings.liftSpeed * dt;
  const lift = CRANK_R * (1 - Math.cos(crank.theta));
  poseMover('Comb', { t: new THREE.Vector3(0, 0, lift) });
  {
    const q = tmpQ.setFromAxisAngle(yAxis, -crank.theta);
    setNodePose(nodes.Crank, crankCenter.clone().sub(crankCenter.clone().applyQuaternion(q)), q);
  }
  poseMover('Shuttle', { t: SHUTTLE_AXIS.clone().multiplyScalar(disp.s) });
  poseMover('Swing', { q: new THREE.Quaternion().setFromAxisAngle(zAxis, swing.angle * Math.PI / 180), pivot });
  poseMover('Sorter', { q: new THREE.Quaternion().setFromAxisAngle(zAxis, sorter.angle * Math.PI / 180), pivot: sortPivot });

  // 受信・捨て箱・落下
  for (const b of balls) {
    if (b.state === 'line') for (const name of ['B', 'C']) if (onRail(`Catch${name}`, b.pos)) { receive(b, name); break; }
    if (b.state === 'line' && b.pos.z < 6 && Math.abs(b.pos.x - BIN.x) < 5.5 && Math.abs(b.pos.y - BIN.y) < 5.5) {
      b.state = 'dropped';
      b.binAt = simTime;
      traceOf(b, 'bin');
    }
    if ((b.state === 'line' || b.state === 'return') && b.pos.z < 3) {
      const st = b.state;
      removeBall(b); stats.lost++;
      // デバッグ: 落ちる前の 2 秒間の軌跡（0.25 秒ごと）
      (stats.lostAt ??= []).push(`${st} ${b.color} t=${simTime.toFixed(1)} path=${(b.hist ?? []).map((p) => p.map((v) => v.toFixed(0)).join(',')).join(' > ')}`);
    }
    if (Math.round(simTime / dt) % 60 === 0) { (b.hist ??= []).push(b.pos.toArray()); if (b.hist.length > 8) b.hist.shift(); }
  }
  magazineLogic();
  // 係員: 捨て箱に落ちて 4 秒たったボールを戻りレールへ戻す（ボールは白黒 18 個ずつしかないので、すぐ循環させる）
  if (Math.floor(simTime) !== Math.floor(simTime - dt) && balls.some((b) => b.state === 'dropped' && simTime - b.binAt > 4)) returnBinBalls(null, 4);

  for (const a of acks) {
    a.t += dt / ACK_DELAY;
    if (a.t >= 1) { onAck(a.dest, a.seq); scene.remove(a.mesh); a.done = true; }
    else a.mesh.position.copy(a.curve.getPointAt(a.t)).z += 1.0;
  }
  acks = acks.filter((a) => !a.done);

  world.step();
  balls = balls.filter((b) => b.state !== 'gone');
  for (const b of balls) {
    const t = b.body.translation();
    b.pos.set(t.x, t.y, t.z);
  }
}

// ---------- UI ----------
const $ = (id) => document.getElementById(id);
function bindRange(id, fmt = (v) => v.toFixed(2)) {
  const el = $(id), out = $(`${id}Val`);
  const upd = () => { settings[id] = Number(el.value); out.textContent = fmt(settings[id]); };
  el.addEventListener('input', upd);
  upd();
}
bindRange('liftSpeed');
bindRange('speed');
bindRange('buffer', (v) => String(v));
bindRange('loss', (v) => `${Math.round(v * 100)}%`);
bindRange('window', (v) => String(v));
bindRange('rto', (v) => String(v));

function log(html) {
  const el = $('log');
  el.insertAdjacentHTML('afterbegin', `<div>${html}</div>`);
  while (el.children.length > 80) el.lastChild.remove();
}
function send() {
  const text = $('text').value;
  if (text) senders[$('dest').value].waiting.push(...new TextEncoder().encode(text));
}
$('send').addEventListener('click', send);
$('text').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) send(); });
$('tint').addEventListener('change', (e) => {
  tintHeader = e.target.checked;
  for (const b of balls) b.mesh.material = ballMaterial(b);
});

function reset() {
  for (const b of balls) removeBall(b);
  balls = [];
  for (const a of acks) scene.remove(a.mesh);
  acks = [];
  emitQueue.length = 0;
  emitting = null;
  swingQueue = [];
  Object.assign(disp, { state: 'idle', s: 0, timer: 0, ball: null });
  Object.assign(router, { readCount: 0, header: [], dest: null, route: null });
  Object.assign(senders, { B: newSender(), C: newSender() });
  cc.cwnd = 1;
  rrNext = 'B';
  Object.assign(stats, { lost: 0, dropOverflow: 0, dropNoise: 0, retx: 0, rtt: null, misroute: 0, sortError: 0 });
  delete stats.lostAt; delete stats.sortAt;
  trace.clear();
  Object.assign(sorter, { angle: SORT.W, target: SORT.W });
  Object.assign(swing, { angle: 0, target: undefined });
  routerLabel.textContent = '宛先を待っています';
  for (const t of Object.values(terminals)) { t.framer.reset(); t.rr.reset(); }
  $('log').innerHTML = '';
  stockBalls();
  updateStats();
}
$('returnBin').addEventListener('click', () => returnBinBalls());
$('reset').addEventListener('click', reset);
$('reliable').addEventListener('change', (e) => { settings.reliable = e.target.checked; reset(); });

function updateStats() {
  const pending = Object.values(senders).reduce((n, s) => n + s.waiting.length, 0) + emitQueue.length + (emitting ? 1 : 0);
  $('sPending').textContent = pending;
  for (const d of ['B', 'C']) {
    const seqs = [...senders[d].inflight.keys()];
    $(`sInflight${d}`).textContent = settings.reliable
      ? (seqs.length ? seqs.join(', ') : 'なし') : '-';
    const t = terminals[d];
    $(`recv${d}`).textContent = t.rr.text;
    $(`wait${d}`).textContent = settings.reliable && t.rr.waitingFor !== null ? `（順番号${t.rr.waitingFor}の到着待ち）` : '';
  }
  $('sCwnd').textContent = settings.reliable ? `${cwndNow()} / ${settings.window}` : '-';
  $('sBuffer').textContent = `${queueOf(null)} 個（${settings.buffer} 個以上で混雑）`;
  $('sDrop').textContent = `${stats.dropOverflow} / ${stats.dropNoise}`;
  $('sRetx').textContent = stats.retx;
  $('sDup').textContent = terminals.B.rr.dups + terminals.C.rr.dups;
  $('sRtt').textContent = stats.rtt === null ? '-' : `${stats.rtt.toFixed(1)} 秒`;
  $('sLost').textContent = stats.lost + (stats.misroute ? `（誤配送 ${stats.misroute}）` : '');
  const count = (state, color) => balls.filter((b) => b.state === state && b.color === color).length;
  $('sPool').textContent = ['W', 'B'].map((c) => `${count('mag', c)}+${count('return', c)}`).join(' / ');
  $('sBin').textContent = balls.filter((b) => b.state === 'dropped').length;
  $('sSortErr').textContent = stats.sortError;
}

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
  labelRenderer.setSize(innerWidth, innerHeight);
});

// ---------- ループ ----------
stockBalls();
let acc = 0, last = performance.now(), statT = 0;
function frame(now) {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  acc += dt * settings.speed;
  let n = 0;
  while (acc >= STEP && n++ < 60) { tick(STEP); acc -= STEP; }
  if (n >= 60) acc = 0;
  for (const b of balls) {
    b.mesh.position.copy(b.pos);
    const r = b.body.rotation();
    b.mesh.quaternion.set(r.x, r.y, r.z, r.w);
  }
  if ((statT += dt) > 0.25) { statT = 0; updateStats(); }
  controls.update();
  renderer.render(scene, camera);
  labelRenderer.render(scene, camera);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// デバッグ用: sim.advance(秒) で早送り
window.sim = {
  balls: () => balls, senders, terminals, settings, send, reset, disp, swing, router, crank, nodes, scene, THREE, sorter, world, RAPIER, frameBody, movers, rails, camera, controls,
  // 14 個そろわずに分かれたパケット（受信・捨て箱の行き先が混ざったもの）
  badPackets: () => [...trace].filter(([, t]) => t.B + t.C + t.bin !== 14 || [t.B, t.C, t.bin].filter(Boolean).length > 1),
  trace,
  advance(seconds) { for (let i = 0; i < seconds / STEP; i++) tick(STEP); updateStats(); },
  stats: () => ({
    time: +simTime.toFixed(1), ...stats, line: balls.filter((b) => b.state === 'line').length,
    dropped: balls.filter((b) => b.state === 'dropped').length, mag: balls.filter((b) => b.state === 'mag').length,
    ret: balls.filter((b) => b.state === 'return').length, total: balls.length, queue: queueOf(null),
    emitQueue: emitQueue.length, cwnd: +cc.cwnd.toFixed(2), inflightB: [...senders.B.inflight.keys()], inflightC: [...senders.C.inflight.keys()],
    B: terminals.B.rr.text, C: terminals.C.rr.text, dups: terminals.B.rr.dups + terminals.C.rr.dups,
  }),
};
