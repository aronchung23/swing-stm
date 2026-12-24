/* scene.js - three.js 3D 場景：球館、球場、球網、角色、球拍、羽球與特效 */
import * as THREE from '../vendor/three.module.min.js';
import { COURT } from './sim.js';
import { RACKET, racketCenter, humanCenter } from './racket.js';
import { STANCE, GRIP_TO_CENTER, chestCenter, wantedWeight, stanceWeight } from './stance.js';
import { SERVE, serving, serveClock, stand, ballAt, place, direct, dropHeight, humanGrip, aiSwing, ease as toward } from './serve.js';

const PLAYER_COLORS = [0x2f7de1, 0xe5484d];
const SHUTTLE_SCALE = 2.4;        // 真實尺寸在畫面上太小，放大方便看
const TRAIL_LEN = 28;
// 角色跨步去碰球最快幾 m/s。太慢球就不在拍面上：271 顆真人的球，打到前一格拍子離球（中位數 / 90%）12 m/s 是 20 / 54 公分，
// 24 是 6 / 33 公分，跟不限速一樣；身體一格最多移 40 公分，以前是 77（90%）。
const STEP_SPEED = 24;

function courtTexture() {
  const pxPerM = 96, margin = 2.0;
  const W = (COURT.halfWidDoubles * 2 + margin * 2) * pxPerM;
  const H = (COURT.halfLen * 2 + margin * 2) * pxPerM;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const g = c.getContext('2d');
  g.fillStyle = '#1f6f54';
  g.fillRect(0, 0, W, H);
  const X = (m) => (m + COURT.halfWidDoubles + margin) * pxPerM;
  const Z = (m) => (m + COURT.halfLen + margin) * pxPerM;
  // 場內顏色稍亮
  g.fillStyle = '#2a8a67';
  g.fillRect(X(-COURT.halfWidDoubles), Z(-COURT.halfLen), COURT.halfWidDoubles * 2 * pxPerM, COURT.halfLen * 2 * pxPerM);
  g.strokeStyle = '#f4f7f2';
  g.lineWidth = 0.05 * pxPerM;
  const line = (x1, z1, x2, z2) => { g.beginPath(); g.moveTo(X(x1), Z(z1)); g.lineTo(X(x2), Z(z2)); g.stroke(); };
  const wD = COURT.halfWidDoubles, wS = COURT.halfWid, L = COURT.halfLen, s = COURT.serviceLine;
  g.strokeRect(X(-wD), Z(-L), wD * 2 * pxPerM, L * 2 * pxPerM);
  line(-wS, -L, -wS, L); line(wS, -L, wS, L);                 // 單打邊線
  line(-wD, -s, wD, -s); line(-wD, s, wD, s);                 // 前發球線
  line(0, -L, 0, -s); line(0, s, 0, L);                       // 中線
  line(-wD, -L + 0.76, wD, -L + 0.76); line(-wD, L - 0.76, wD, L - 0.76);   // 雙打後發球線
  const t = new THREE.CanvasTexture(c);
  t.anisotropy = 8;
  t.colorSpace = THREE.SRGBColorSpace;
  return { tex: t, w: W / pxPerM, h: H / pxPerM };
}

function netTexture() {
  const c = document.createElement('canvas');
  c.width = 1024; c.height = 128;
  const g = c.getContext('2d');
  g.clearRect(0, 0, c.width, c.height);
  g.strokeStyle = 'rgba(30,30,30,0.85)';
  g.lineWidth = 1.5;
  for (let x = 0; x <= c.width; x += 8) { g.beginPath(); g.moveTo(x, 0); g.lineTo(x, c.height); g.stroke(); }
  for (let y = 0; y <= c.height; y += 8) { g.beginPath(); g.moveTo(0, y); g.lineTo(c.width, y); g.stroke(); }
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, c.width, 12);                               // 上緣白布條
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function makeRacket(color) {
  const grp = new THREE.Group();
  const dark = new THREE.MeshStandardMaterial({ color: 0x222831, roughness: 0.6 });
  const frame = new THREE.MeshStandardMaterial({ color, roughness: 0.35, metalness: 0.3 });
  const handle = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.018, 0.2, 10), dark);
  handle.position.y = 0.1;
  const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.006, 0.006, 0.22, 8), frame);
  shaft.position.y = 0.31;
  const head = new THREE.Mesh(new THREE.TorusGeometry(0.1, 0.008, 8, 28), frame);
  head.scale.set(1, RACKET.longRatio, 1);
  head.position.y = RACKET.stringCenter;
  const strings = new THREE.Mesh(
    new THREE.CircleGeometry(RACKET.stringRadius, 24),
    new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.28, side: THREE.DoubleSide }));
  strings.scale.set(1, RACKET.longRatio, 1);
  strings.position.y = RACKET.stringCenter;
  grp.add(handle, shaft, head, strings);
  grp.traverse((m) => { if (m.isMesh && m !== strings) m.castShadow = true; });
  grp.scale.setScalar(RACKET.scale);
  return grp;
}

/* 原創的簡單角色：圓頭、膠囊身體、小短腿 */
function makePlayer(color) {
  const grp = new THREE.Group();
  const skin = new THREE.MeshStandardMaterial({ color: 0xf2c9a0, roughness: 0.7 });
  const shirt = new THREE.MeshStandardMaterial({ color, roughness: 0.55 });
  const shorts = new THREE.MeshStandardMaterial({ color: 0x1d2433, roughness: 0.7 });
  const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.2, 0.42, 6, 14), shirt);
  body.position.y = 1.02;
  const hips = new THREE.Mesh(new THREE.CylinderGeometry(0.19, 0.17, 0.2, 14), shorts);
  hips.position.y = 0.7;
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.17, 20, 16), skin);
  head.position.y = 1.56;
  const band = new THREE.Mesh(new THREE.TorusGeometry(0.165, 0.022, 8, 20), shirt);
  band.rotation.x = Math.PI / 2;
  band.position.y = 1.62;
  const legs = [];
  const shoeGeo = new THREE.SphereGeometry(0.10, 12, 8);
  for (const sx of [-1, 1]) {
    const leg = new THREE.Mesh(new THREE.CapsuleGeometry(0.065, 0.42, 4, 8), skin);
    leg.position.set(sx * 0.1, 0.32, 0);
    legs.push(leg);
    const shoe = new THREE.Mesh(shoeGeo, shorts);
    shoe.scale.set(0.86,0.57,1.42);
    shoe.position.set(0,-0.25,0.04);
    leg.add(shoe);
    grp.add(leg);
  }
  grp.add(body, hips, head, band);
  grp.traverse((m) => { if (m.isMesh) m.castShadow = true; });
  const racket = makeRacket(color);
  // 手臂獨立於身體的跑步擺動，以世界座標連到握把。
  const arm = new THREE.Group();
  const limb = (radius, material) => {
    const m = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, 1, 10), material);
    m.castShadow = true;
    arm.add(m);
    return m;
  };
  const palm = () => {
    const m = new THREE.Mesh(new THREE.SphereGeometry(0.058,12,8), skin);
    m.castShadow = true;
    arm.add(m);
    return m;
  };
  const elbow = () => {                               // 關節補一顆球，手肘彎的時候才不會露出缺口
    const m = new THREE.Mesh(new THREE.SphereGeometry(0.056,12,8), skin);
    arm.add(m);
    return m;
  };
  const upper = limb(0.066, shirt), forearm = limb(0.047, skin), hand = palm(), joint = elbow();
  const left = { upper: limb(0.066, shirt), forearm: limb(0.047, skin), hand: palm(), joint: elbow() };      // 沒拿拍的手
  return { grp, legs, racket, body, arm, upper, forearm, hand, joint, left };
}

const upAxis = new THREE.Vector3(0,1,0);
const ease = t => THREE.MathUtils.smoothstep(t,0,1);

// 拍心在擊球當刻通過遊戲的接觸點。引拍參考預測球位，隨揮依出球種類收向身前。
function animatedRacket(game, i) {
  const pl = game.players[i], side = i === 0 ? 1 : -1;
  const [rx,ry,rz] = STANCE.aiDir;
  const dir = new THREE.Vector3(rx*side,ry,rz*side).normalize();
  const center = new THREE.Vector3(...chestCenter(i,pl,dir.toArray()));      // 等球時握在胸前
  const hit = pl.lastHit;
  const age = hit ? game.time-hit.t : Infinity;
  let pos, weight, follow = 0, low, defend = false;
  if (age < 0.40) {
    pos = hit.pos;
    low = hit.shot === 'serve' || hit.shot === 'lift' || hit.pos[1] < 1.35;
    defend = hit.shot === 'drive';
    follow = ease(age/0.19);
    weight = 1-ease((age-0.19)/0.21);
  } else if (game.phase === 'serve' && game.server === i) {
    pos = game.shuttle.p;
    low = pos[1] < 1.35;                              // 接殺練習：發球機把球拋高再往下殺
    weight = game.ai[i] ? ease((0.55-pl.aiDelay)/0.45) : 0.7;
  } else if (game.phase === 'rally' && game.lastHitter !== i && pl.intercept) {
    pos = pl.intercept.pos;
    low = pos[1] < 1.35;
    weight = ease(1-(pl.intercept.time-game.time)/0.38);
  }
  if (pos && weight > 0) {
    const shoulder = new THREE.Vector3(pl.x+0.20*side,1.35,pl.z-0.10*side);
    const reach = new THREE.Vector3(...pos).sub(shoulder).clampLength(0,1.34);
    const strikeDir = reach.clone();
    strikeDir.x += 0.20*side;
    strikeDir.y += low ? -0.24 : 0.16;
    strikeDir.normalize();
    // 拍面先留在球後，接觸後才穿向前方。
    if (age >= 0.40) {
      reach.z += side*(low ? 0.17 : 0.38);
      reach.y += low ? -0.08 : 0.14;
      strikeDir.z += 0.5*side;
    }
    const finishDir = new THREE.Vector3(-0.53*side,low ? 0.62 : defend ? 0.10 : -0.36,-0.75*side).normalize();
    const finish = shoulder.clone().addScaledVector(finishDir,0.90);
    center.lerp(shoulder.add(reach).lerp(finish,follow),weight);
    dir.lerp(strikeDir.normalize().lerp(finishDir,follow).normalize(),weight).normalize();
  }
  if (pl.swingT > 0 && age >= 0.40) {
    const phase = 1-pl.swingT/0.28;
    const arc = Math.sin(Math.PI*phase);
    dir.lerp(new THREE.Vector3(-0.42*side,0.10,-0.90*side),arc).normalize();
    center.lerp(new THREE.Vector3(...racketCenter(i,pl,dir.toArray())),arc);
  }
  return { center, dir };
}

function placeLimb(mesh, from, to) {
  const axis = new THREE.Vector3().subVectors(to,from);
  mesh.position.copy(from).lerp(to,0.5);
  mesh.scale.y = axis.length();
  mesh.quaternion.setFromUnitVectors(upAxis,axis.normalize());
}

/* 肩膀到手的兩節手臂。bend 是手肘偏向哪邊；手太遠就停在伸直的地方 */
const ARM = 0.33;
function placeArm(part, shoulder, hand, bend) {
  const axis = hand.clone().sub(shoulder);
  if (axis.length() > ARM * 2) hand = shoulder.clone().addScaledVector(axis, ARM * 2 / axis.length());
  part.hand.position.copy(hand);
  const half = Math.min(axis.length(), ARM * 2) / 2;
  axis.normalize();
  bend.addScaledVector(axis, -axis.dot(bend)).normalize();
  const elbow = shoulder.clone().lerp(hand, 0.5).addScaledVector(bend, Math.sqrt(Math.max(0, ARM ** 2 - half ** 2)));
  placeLimb(part.upper, shoulder, elbow);
  placeLimb(part.forearm, elbow, hand);
  part.joint.position.copy(elbow);
}

function makeShuttle() {
  const grp = new THREE.Group();
  const cork = new THREE.Mesh(
    new THREE.SphereGeometry(0.014, 12, 10),
    new THREE.MeshStandardMaterial({ color: 0xf7f0dc, roughness: 0.6 }));
  cork.position.y = 0.0;
  const skirt = new THREE.Mesh(
    new THREE.ConeGeometry(0.034, 0.07, 16, 1, true),
    new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.8, side: THREE.DoubleSide, emissive: 0x444444 }));
  // 圓錐尖端朝球頭（+y），開口拖在尾端（-y）。
  skirt.position.y = -0.04;
  grp.add(cork, skirt);
  grp.traverse((m) => { if (m.isMesh) m.castShadow = true; });
  grp.scale.setScalar(SHUTTLE_SCALE);
  return grp;
}

export class View {
  constructor(canvas) {
    this.canvas = canvas;
    const r = new THREE.WebGLRenderer({ canvas, antialias: true });
    r.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFSoftShadowMap;
    r.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer = r;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0f1a2b);
    scene.fog = new THREE.Fog(0x0f1a2b, 26, 60);
    this.scene = scene;

    this.buildArena();
    this.buildActors();
    this.buildEffects();

    this.cams = [0, 1].map(() => new THREE.PerspectiveCamera(50, 1, 0.1, 120));
    this.shake = 0;
    this.camX = [0, 0];
    this.camState = [0, 1].map(() => ({ x: 0, y: 4.3, z: 12.6, ly: 1.0, lz: -1.5 }));
    this.resize();
  }

  buildArena() {
    const s = this.scene;
    s.add(new THREE.HemisphereLight(0xdfe9ff, 0x3a3226, 1.15));
    const sun = new THREE.DirectionalLight(0xffffff, 1.9);
    sun.position.set(6, 16, 5);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    Object.assign(sun.shadow.camera, { left: -9, right: 9, top: 11, bottom: -11, near: 1, far: 40 });
    sun.shadow.bias = -0.0004;
    s.add(sun);

    // 木地板
    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(60, 60),
      new THREE.MeshStandardMaterial({ color: 0xb98a55, roughness: 0.75 }));
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -0.01;
    floor.receiveShadow = true;
    s.add(floor);

    // 球場地墊
    const ct = courtTexture();
    const court = new THREE.Mesh(
      new THREE.PlaneGeometry(ct.w, ct.h),
      new THREE.MeshStandardMaterial({ map: ct.tex, roughness: 0.85 }));
    court.rotation.x = -Math.PI / 2;
    court.receiveShadow = true;
    s.add(court);

    // 球網與網柱
    const netW = COURT.halfWidDoubles * 2;
    const net = new THREE.Mesh(
      new THREE.PlaneGeometry(netW, 0.76),
      new THREE.MeshBasicMaterial({ map: netTexture(), transparent: true, side: THREE.DoubleSide, depthWrite: false }));
    net.position.set(0, COURT.netH - 0.38, 0);
    s.add(net);
    const postMat = new THREE.MeshStandardMaterial({ color: 0xdfe3ea, metalness: 0.5, roughness: 0.4 });
    for (const sx of [-1, 1]) {
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, COURT.netH, 12), postMat);
      post.position.set(sx * (COURT.halfWidDoubles + 0.02), COURT.netH / 2, 0);
      post.castShadow = true;
      s.add(post);
    }

    // 牆面與觀眾席（兩側）
    const wallMat = new THREE.MeshStandardMaterial({ color: 0x1c2f4d, roughness: 0.9 });
    const mkWall = (w, h, x, y, z, ry) => {
      const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), wallMat);
      m.position.set(x, y, z); m.rotation.y = ry; s.add(m);
    };
    mkWall(40, 12, 0, 6, -18, 0);
    mkWall(40, 12, 0, 6, 18, Math.PI);
    mkWall(40, 12, -13, 6, 0, Math.PI / 2);
    mkWall(40, 12, 13, 6, 0, -Math.PI / 2);

    const standMat = new THREE.MeshStandardMaterial({ color: 0x24354f, roughness: 0.9 });
    const crowdGeo = new THREE.SphereGeometry(0.2, 8, 6);
    const crowdMat = new THREE.MeshStandardMaterial({ roughness: 0.8 });
    const rows = 5, perRow = 34;
    const crowd = new THREE.InstancedMesh(crowdGeo, crowdMat, rows * perRow * 2);
    const m4 = new THREE.Matrix4(), col = new THREE.Color();
    let k = 0, seed = 12345;
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
    for (const sx of [-1, 1]) {
      for (let row = 0; row < rows; row++) {
        const step = new THREE.Mesh(new THREE.BoxGeometry(1.0, 0.5, 30), standMat);
        step.position.set(sx * (7.2 + row * 1.0), 0.25 + row * 0.5, 0);
        step.receiveShadow = true;
        s.add(step);
        for (let i = 0; i < perRow; i++) {
          m4.makeTranslation(sx * (7.2 + row * 1.0), 0.78 + row * 0.5 + rnd() * 0.08, -14 + i * 0.85 + rnd() * 0.3);
          crowd.setMatrixAt(k, m4);
          col.setHSL(rnd(), 0.45, 0.45 + rnd() * 0.25);
          crowd.setColorAt(k++, col);
        }
      }
    }
    s.add(crowd);

    // 天花板燈條
    const lampMat = new THREE.MeshBasicMaterial({ color: 0xfff6dd });
    for (let z = -12; z <= 12; z += 6) {
      for (const x of [-4, 4]) {
        const lamp = new THREE.Mesh(new THREE.BoxGeometry(2.4, 0.08, 0.5), lampMat);
        lamp.position.set(x, 11, z);
        s.add(lamp);
      }
    }
  }

  buildActors() {
    this.players = PLAYER_COLORS.map((c, i) => {
      const p = makePlayer(c);
      p.grp.rotation.y = i === 0 ? Math.PI : 0;     // 模型預設面向 +z；玩家 0 要面向 -z
      this.scene.add(p.grp);
      this.scene.add(p.racket);
      this.scene.add(p.arm);
      p.bob = 0;
      return p;
    });

    this.shuttle = makeShuttle();
    this.scene.add(this.shuttle);

    // 羽球正下方的影子圓點（判斷落點的重要線索）
    this.blob = new THREE.Mesh(
      new THREE.CircleGeometry(0.13, 20),
      new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.4, depthWrite: false }));
    this.blob.rotation.x = -Math.PI / 2;
    this.scene.add(this.blob);

    // 軌跡
    const pos = new Float32Array(TRAIL_LEN * 3), colr = new Float32Array(TRAIL_LEN * 3);
    const tg = new THREE.BufferGeometry();
    tg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    tg.setAttribute('color', new THREE.BufferAttribute(colr, 3));
    this.trail = new THREE.Line(tg, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.9 }));
    this.trail.frustumCulled = false;
    this.scene.add(this.trail);
    this.trailPts = [];
  }

  buildEffects() {
    this.rings = [];
    for (let i = 0; i < 6; i++) {
      const m = new THREE.Mesh(
        new THREE.RingGeometry(0.8, 1.0, 32),
        new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false }));
      m.visible = false;
      this.scene.add(m);
      this.rings.push({ m, t: 0, dur: 0.4, size: 1, ground: false });
    }
    this.ringIdx = 0;
  }

  ring(pos, color, size, ground, dur = 0.4) {
    const r = this.rings[this.ringIdx++ % this.rings.length];
    r.m.position.set(pos[0], Math.max(pos[1], 0.02), pos[2]);
    r.m.material.color.setHex(color);
    r.m.visible = true;
    r.t = 0; r.dur = dur; r.size = size; r.ground = ground;
    r.m.rotation.set(ground ? -Math.PI / 2 : 0, 0, 0);
  }

  hitEffect(pos, shot, power) {
    const strong = shot === 'smash';
    this.ring(pos, strong ? 0xffd34d : 0xffffff, strong ? 0.9 : 0.5, false, strong ? 0.45 : 0.3);
    if (strong) this.shake = 0.12 + power * 0.1;
  }

  landEffect(pos, inBounds) {
    this.ring(pos, inBounds ? 0x7dff9b : 0xff6b6b, 0.7, true, 0.9);
  }

  resize() {
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    this.renderer.setSize(w, h, false);
    this.w = w; this.h = h;
  }

  /* racketPose[i]: {dir:[x,y,z], normal:[x,y,z], gyro} 或 null（沒有板子時用動畫）；assist 是擊球輔助等級 */
  update(game, racketPose, dt, follow = [false, false], assist = 0.6) {
    const tmpX = new THREE.Vector3(), tmpY = new THREE.Vector3(), tmpZ = new THREE.Vector3();
    const basis = new THREE.Matrix4();

    for (let i = 0; i < 2; i++) {
      const pl = game.players[i], v = this.players[i];
      const fwd = i === 0 ? -1 : 1;                 // 面向的 z 方向
      const moving = Math.hypot(pl.tx - pl.x, pl.tz - pl.z) > 0.05;
      v.bob += dt * (moving ? 14 : 3);
      const hop = moving ? Math.abs(Math.sin(v.bob)) * 0.06 : Math.sin(v.bob) * 0.012;
      // 真人：判定假設腳步 / 手臂把拍心送到範圍內的球那裡（sim.js 的 reachShift），畫面照同一個假設畫：
      // 左右前後由身體跨一步補上（最快 STEP_SPEED），上下由手臂抬放補上。只平滑一點點，太慢球就不在拍面上了。
      const want = racketPose[i] && game.reachShift ? game.reachShift(i, racketPose[i], assist) : [0, 0, 0];
      v.shift ??= new THREE.Vector3();
      const go = new THREE.Vector3(...want).sub(v.shift).multiplyScalar(Math.min(1, 1 - Math.exp(-dt / 0.01)));
      const slow = Math.min(1, STEP_SPEED * dt / (Math.hypot(go.x, go.z) || 1));
      v.shift.add(go.set(go.x * slow, go.y, go.z * slow));
      // 發球：側身、站到球的後面（serve.js；只影響畫面）。e 是擺姿勢的比重，走到位才開始擺
      const near = game.phase !== 'serve' || Math.hypot(pl.tx - pl.x, pl.tz - pl.z) < SERVE.near;
      const serve = v.serve ??= { e: 0, swing: 0, let: 0 };
      const act = serving(game, i) && near;
      serve.e = toward(serve.e, act ? 1 : 0, dt, act ? SERVE.in : SERVE.out);
      const side = i === 0 ? 1 : -1, [stepR, stepF] = stand(game.ai[i]);
      v.grp.position.set(pl.x + v.shift.x + side * stepR * serve.e, hop, pl.z + v.shift.z - side * stepF * serve.e);
      v.grp.rotation.y = (i === 0 ? Math.PI : 0) - SERVE.turn * serve.e;
      const lunge = Math.min(0.75, Math.hypot(v.shift.x, v.shift.z) * 1.2);      // 跨步時兩腿張開
      const stride = Math.max(lunge, SERVE.stride * serve.e);
      v.legs[0].rotation.x = moving ? Math.sin(v.bob) * 0.7 : stride;
      v.legs[1].rotation.x = moving ? -Math.sin(v.bob) * 0.7 : -stride;
      v.grp.rotation.z = moving ? THREE.MathUtils.clamp((pl.tx - pl.x) * -0.08 * fwd, -0.15, 0.15) : 0;

      // 球拍方向
      let dir, normal, animatedCenter;
      const pose = racketPose[i];
      if (pose) {
        dir = pose.dir; normal = pose.normal;
      } else {
        const animated = animatedRacket(game,i);
        animatedCenter = animated.center;
        if (serve.e > 0.01) {
          const move = aiSwing(serveClock(game, i)), d = direct(i, move.dir), g = place(i, v.grp.position, move.grip);
          animated.dir.lerp(new THREE.Vector3(...d), serve.e).normalize();
          animatedCenter.lerp(new THREE.Vector3(...g.map((q, k) => q + d[k] * GRIP_TO_CENTER)), serve.e);
        }
        dir = animated.dir.toArray();
        normal = [0,0,fwd];
      }
      tmpY.set(dir[0], dir[1], dir[2]).normalize();
      tmpZ.set(normal[0], normal[1], normal[2]);
      tmpZ.addScaledVector(tmpY, -tmpZ.dot(tmpY));
      if (tmpZ.lengthSq() < 1e-6) {
        tmpZ.set(Math.abs(tmpY.x) < 0.8 ? 1 : 0,Math.abs(tmpY.x) < 0.8 ? 0 : 1,0);
        tmpZ.addScaledVector(tmpY,-tmpZ.dot(tmpY));
      }
      tmpZ.normalize();
      tmpX.crossVectors(tmpY, tmpZ);
      basis.makeBasis(tmpX, tmpY, tmpZ);
      v.racket.quaternion.setFromRotationMatrix(basis);
      const center = animatedCenter ?? new THREE.Vector3(...humanCenter(i, { x: pl.x + v.shift.x, z: pl.z + v.shift.z },
        tmpY.toArray(), pl.swingT > 0 ? pl.armSwing : null)).add(new THREE.Vector3(0, v.shift.y, 0));
      // 沒在揮的時候握在胸前，開始揮才移到判定用的位置（stance.js；只影響畫面）
      if (!animatedCenter) {
        const w = stanceWeight(v.stance ??= {}, act ? 0 : wantedWeight(game, i, pose), dt);
        if (w < 1) center.lerp(new THREE.Vector3(...chestCenter(i, v.grp.position, tmpY.toArray())), 1 - w);
        // 發球：手在腰旁，揮的時候拍頭從球的位置掃過去
        const fast = act && (game.phase !== 'serve' || pose.gyro > STANCE.fast) ? 1 : 0;
        serve.swing = toward(serve.swing, fast, dt, fast ? 0.05 : 0.2);
        if (serve.e > 0.01) {
          const rel = [side * tmpY.x, tmpY.y, -side * tmpY.z];
          const g = place(i, v.grp.position, humanGrip(rel, serve.swing));
          center.lerp(new THREE.Vector3(...g).addScaledVector(tmpY, GRIP_TO_CENTER), serve.e);
        }
      }
      v.racket.position.copy(center).addScaledVector(tmpY,-RACKET.stringCenter*RACKET.scale);
      v.hand.position.copy(v.racket.position).addScaledVector(tmpY,0.085*RACKET.scale);
      v.grp.updateMatrixWorld();
      const shoulder = v.grp.localToWorld(new THREE.Vector3(-0.18,1.32,0));
      const axis = v.hand.position.clone().sub(shoulder);
      const half = axis.length()/2;
      axis.normalize();
      const bend = new THREE.Vector3(-0.45*fwd,-1,-0.32*fwd);
      bend.addScaledVector(axis,-axis.dot(bend)).normalize();
      const elbow = shoulder.clone().lerp(v.hand.position,0.5).addScaledVector(bend,Math.sqrt(Math.max(0,0.33**2-half**2)));
      placeLimb(v.upper,shoulder,elbow);
      placeLimb(v.forearm,elbow,v.hand.position);
      v.joint.position.copy(elbow);
      // 左手（在身體的座標裡算，跑步時才不會落在後面）：平常彎著放在身體前面保持平衡，發球時拿著球
      const sway = moving ? Math.sin(v.bob) : 0, free = new THREE.Vector3(0.33, 1.10 + sway * 0.05, 0.24 + sway * 0.16);
      const holding = game.phase === 'serve' && game.server === i;
      if (holding) {
        const left = -serveClock(game, i), show = game.ai[i] ? [0, 0, 0] : SERVE.show;
        serve.let = (game.ai[i] ? left < SERVE.release : serve.swing > 0.5) ? serve.let + dt : 0;
        const p = game.shuttle.p, up = game.ai[i] && act ? dropHeight(left) * serve.e : 0;
        this.served = { p: [p[0] + side * show[0], p[1] + show[1] + up, p[2] - side * show[2]], tilt: game.ai[i] ? 0 : side * SERVE.tilt };
        const open = Math.min(1, serve.let / 0.12);                          // 放手：手往旁邊讓開
        const grab = SERVE.fingers[game.ai[i] ? 'ai' : 'human'].map((q, k) => q + [-0.16, -0.05, -0.10][k] * open);
        free.copy(v.grp.worldToLocal(new THREE.Vector3(...this.served.p).add(new THREE.Vector3(side * grab[0], grab[1], -side * grab[2]))));
      }
      serve.hand ??= free.clone();
      serve.hand.lerp(free, 1 - Math.exp(-dt / (holding ? 0.03 : 0.10)));
      placeArm(v.left, v.grp.localToWorld(new THREE.Vector3(0.18,1.32,0)), v.grp.localToWorld(serve.hand.clone()),
        new THREE.Vector3((holding ? -0.10 : 0.45)*fwd,-1,-0.32*fwd));
    }

    // 羽球：球頭朝飛行方向。停在拍面（game.stopped，等 H 確定打到）時畫在停住的位置；
    // 放開（打出去或揮空）那一格跟模擬位置的落差，30 ms 時間常數收掉，不會瞬移
    const sh = game.shuttle;
    const held = game.stopped?.p ?? null;
    if (this.heldAt && !held) this.ballOffset = this.heldAt.map((v, k) => v - sh.p[k]);
    if (game.phase !== 'serve' && this.served) {
      this.ballOffset = this.served.p.map((v, k) => v - (game.players[game.lastHitter]?.lastHit?.pos[k] ?? sh.p[k]));
      this.served = null;
    }
    const decay = Math.exp(-dt / 0.03);
    this.ballOffset = held || !this.ballOffset ? [0, 0, 0] : this.ballOffset.map((v) => v * decay);
    this.heldAt = held ? [...held] : null;
    const bp = held ?? this.served?.p ?? sh.p.map((v, k) => v + this.ballOffset[k]);
    this.shuttle.position.set(bp[0], Math.max(bp[1], 0.03), bp[2]);
    const sp = Math.hypot(sh.v[0], sh.v[1], sh.v[2]);
    if (sp > 0.5) {
      tmpY.set(sh.v[0] / sp, sh.v[1] / sp, sh.v[2] / sp);
      this.shuttle.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), tmpY);
    } else if (game.phase === 'serve') {
      this.shuttle.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), tmpY.set(-Math.sin(this.served?.tilt ?? 0), -Math.cos(this.served?.tilt ?? 0), 0.001).normalize());   // 拿在手上：球頭朝下
    }
    this.blob.position.set(bp[0], 0.012, bp[2]);
    const bs = 1 + Math.min(bp[1], 8) * 0.12;
    this.blob.scale.setScalar(bs);
    this.blob.material.opacity = 0.45 / bs;

    // 軌跡
    if (game.phase === 'rally' && sp > 1 && !held) this.trailPts.push([bp[0], bp[1], bp[2]]);
    else if (this.trailPts.length) this.trailPts.shift();
    while (this.trailPts.length > TRAIL_LEN) this.trailPts.shift();
    const pa = this.trail.geometry.attributes.position, ca = this.trail.geometry.attributes.color;
    const n = this.trailPts.length;
    for (let i = 0; i < TRAIL_LEN; i++) {
      const p = this.trailPts[Math.min(i, n - 1)] || sh.p;
      pa.setXYZ(i, p[0], p[1], p[2]);
      const f = n > 1 ? i / (n - 1) : 0;
      ca.setXYZ(i, f, f, f * 0.9);
    }
    pa.needsUpdate = true; ca.needsUpdate = true;
    this.trail.geometry.setDrawRange(0, Math.max(n, 0));

    // 特效
    for (const r of this.rings) {
      if (!r.m.visible) continue;
      r.t += dt;
      const f = r.t / r.dur;
      if (f >= 1) { r.m.visible = false; continue; }
      r.m.scale.setScalar(r.size * (0.3 + f * 1.2));
      r.m.material.opacity = (1 - f) * 0.9;
      if (!r.ground) r.m.lookAt(this.cams[0].position);
    }

    // 鏡頭。真人控制的球員：貼在他背後、跟著他前後左右移動，跑位才看得出來；
    // 電腦 / 示範：固定在場外的轉播視角，橫向稍微跟著球。
    this.shake = Math.max(0, this.shake - dt * 0.5);
    for (let i = 0; i < 2; i++) {
      const s = i === 0 ? 1 : -1, cam = this.cams[i], pl = game.players[i];
      const jx = (Math.random() - 0.5) * this.shake, jy = (Math.random() - 0.5) * this.shake;
      const k = Math.min(1, dt * 4);
      let tx, ty, tz, lookY, lookZ;
      if (follow[i]) {
        tx = THREE.MathUtils.clamp(pl.x * 0.75 + sh.p[0] * 0.1, -2.6, 2.6);
        ty = 3.1;
        tz = Math.min(12.6, Math.abs(pl.z) + 4.8);          // 離球網的距離
        lookY = 1.5;
        lookZ = Math.abs(pl.z) - 9.0;                       // 看向對面場地
      } else {
        tx = THREE.MathUtils.clamp(sh.p[0] * 0.25 + pl.x * 0.2, -1.2, 1.2);
        ty = 4.3; tz = 12.6; lookY = 1.0; lookZ = -1.5;
        if (game.ai.every(Boolean)) {
          tx += 5.4; ty = 4.9; tz = 11.2; lookY = 1.45; lookZ = -0.6;
        }
      }
      const c = this.camState[i];
      c.x += (tx - c.x) * k; c.y += (ty - c.y) * k; c.z += (tz - c.z) * k;
      c.ly += (lookY - c.ly) * k; c.lz += (lookZ - c.lz) * k;
      this.camX[i] = c.x;
      cam.position.set(c.x + jx, c.y + jy, s * c.z);
      cam.lookAt(c.x * (follow[i] ? 0.8 : game.ai.every(Boolean) ? 0.04 : 0.4), c.ly, s * c.lz);
    }
  }

  /* split = true 時左右分割畫面，各自是自己球員的背後視角 */
  render(split) {
    const r = this.renderer, w = this.w, h = this.h;
    if (!split) {
      this.cams[0].aspect = w / h;
      this.cams[0].fov = w / h < 1.2 ? 62 : 50;
      this.cams[0].updateProjectionMatrix();
      r.setScissorTest(false);
      r.setViewport(0, 0, w, h);
      r.render(this.scene, this.cams[0]);
      return;
    }
    r.setScissorTest(true);
    const half = Math.floor(w / 2);
    for (let i = 0; i < 2; i++) {
      const x = i === 0 ? 0 : half;
      this.cams[i].aspect = half / h;
      this.cams[i].fov = 60;
      this.cams[i].updateProjectionMatrix();
      r.setViewport(x, 0, half, h);
      r.setScissor(x, 0, half, h);
      r.render(this.scene, this.cams[i]);
    }
    r.setScissorTest(false);
  }
}
