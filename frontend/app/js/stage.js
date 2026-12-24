// What the books stand on, and the wall behind: a seamless sweep of paper in the page's own colour (or, with a plank
// or in a bookcase, a wall). It is drawn over the page's flat background (main.js clears to it) as a veil: the shade under and beside the
// books, the window's soft shadow, a lamp's pool of light, and the books mirrored faintly in the satin ground.
//
// Every book is an upright box, so all of that can be written down instead of being drawn into shadow maps: what share
// of the room a wall of a given height and width hides from a spot on the ground, and how much of the window or of a
// flame lies behind its outline. That goes into a small picture (a quarter of the screen each way), only when
// something moves; the light itself, with a flame's flicker, is put to it as it's laid over the page.

import * as THREE from 'three';
import { COMMON } from './bookmats.js';
import { roomLight, ROOM_LIGHT_GLSL, PAST_RIMS_GLSL, SOLE_GLSL, OPEN, DAY } from './roomlight.js';

const MAX = 24; // boxes at once
const FLOORS = 3;
const SWEEP = 17; // how far behind the spines the wall stands: close enough for a lamp's glow and the books' shadows
const BEND = 11; // … and how gently the ground turns up into it

const QUAD = `out vec2 vS;
void main() { vS = position.xy; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

// where the ray through a pixel meets the ground or the wall
const GROUND = /* glsl */ `
in vec2 vS;
uniform mat4 unproject; // the screen to the room
uniform vec3 eye;
uniform float floors[${FLOORS}]; // heights, the current one first
uniform vec4 ground; // from z, to z; 1 a sweep, 0 a wall close behind; how much the ground mirrors
uniform float ledge; // how thick the boards are that come out of the wall itself (0: there are none, or real ones)
vec3 view() {
  vec4 q = unproject * vec4(vS, 1.0, 1.0);
  return normalize(q.xyz / q.w - eye);
}
vec3 groundAt(vec3 v, out vec3 n, out float lies) {
  float tw = (ground.x - eye.z) / min(v.z, -1e-4);
  vec3 p = eye + v * tw;
  float base = floors[0];
  lies = 0.0;
  if (ledge > 0.0) { // their front edges, and from below their undersides
    vec3 f = eye + v * ((ground.y - eye.z) / min(v.z, -1e-4));
    for (int i = 0; i < ${FLOORS}; i++) {
      if (f.y <= floors[i] && f.y > floors[i] - ledge) {
        n = vec3(0.0, 0.0, 1.0);
        return f + vec3(0.0, 0.0, 0.02);
      }
      vec3 u = eye + v * ((floors[i] - ledge - eye.y) / max(v.y, 1e-4));
      if (v.y > 1e-4 && u.z > ground.x && u.z < ground.y) {
        n = vec3(0.0, -1.0, 0.0);
        return u - vec3(0.0, 0.02, 0.0);
      }
    }
  }
  for (int i = 0; i < ${FLOORS}; i++) {
    if (v.y > -1e-4 || lies > 0.5) break;
    float t = (floors[i] - eye.y) / v.y;
    vec3 g = eye + v * t;
    if (g.z > ground.x && g.z < ground.y) { p = vec3(g.x, floors[i], g.z); lies = 1.0; base = floors[i]; }
  }
  n = vec3(0.0, lies, 1.0 - lies);
  if (ground.z > 0.5) { // the ground turns up into the wall
    float c = lies > 0.5 ? 0.5 * smoothstep(ground.x + ${BEND.toFixed(1)}, ground.x, p.z) : 0.5 + 0.5 * smoothstep(0.0, ${BEND.toFixed(1)}, p.y - base);
    n = vec3(0.0, cos(c * HALF_PI), sin(c * HALF_PI));
  }
  return p;
}
`;

const PASS = /* glsl */ `
layout(location = 0) out vec4 outShare; // the day here against an open spot; the two lamps, one unit strong; how much is mirrored
layout(location = 1) out vec4 outMirror; // … and in what colour
${ROOM_LIGHT_GLSL.replaceAll('texture2D', 'texture')}
${GROUND}
uniform vec4 boxA[${MAX}]; // middle x, z; cos and sin of its turn
uniform vec4 boxB[${MAX}]; // half its width and depth (a round thing: its radius, -1); its foot and its top
uniform vec3 boxC[${MAX}]; // its colour
uniform int boxes;

vec2 into(vec4 a, vec2 d) { return vec2(d.x * a.z - d.y * a.w, d.x * a.w + d.y * a.z); }
// The sky over a spot on the ground (or, on a wall, all it faces), cut into sixteen slices round it. Of each slice a box
// takes what lies below its top; standing side by side they don't take the same sky twice: the most any takes counts.
const float SLICE = 0.19634954; // half a slice's width
vec4 took[4];
// a box's outline from a spot beside it: the way to its middle (c, and x across it), and how far it reaches either side
void outline(vec2 o, vec2 e, out vec2 c, out vec2 x, out float a0, out float a1) {
  float far = max(length(o), 1e-4);
  c = -o / far;
  x = vec2(-c.y, c.x);
  if (e.y < 0.0) {
    a1 = asin(min(1.0, e.x / far));
    a0 = -a1;
    return;
  }
  vec4 cx = vec4(-e.x, e.x, e.x, -e.x) - o.x;
  vec4 cy = vec4(-e.y, -e.y, e.y, e.y) - o.y;
  vec4 a = atan(cx * x.x + cy * x.y, cx * c.x + cy * c.y);
  a0 = min(min(a.x, a.y), min(a.z, a.w));
  a1 = max(max(a.x, a.y), max(a.z, a.w));
}
void hide(vec2 o, vec2 e, float h0, float h1) { // the spot from the box's middle; half its size; its foot and its top
  if (h1 <= 0.02) return; // (what you stand on hides nothing)
  float far = length(o);
  if (e.y < 0.0 ? far < e.x : abs(o.x) < e.x && abs(o.y) < e.y) {
    if (h0 < 0.02) for (int k = 0; k < 4; k++) took[k] = vec4(1.0);
    return;
  }
  vec2 c, x;
  float a0, a1;
  outline(o, e, c, x, a0, a1);
  float ac = atan(c.y, c.x);
  for (int k = 0; k < 4; k++) {
    vec4 f = vec4(0.0, 1.0, 2.0, 3.0) * 2.0 * SLICE + float(k) * 8.0 * SLICE - ac;
    f = mod(f + 3.14159265, 6.2831853) - 3.14159265;
    vec4 lo = max(vec4(a0), f - SLICE);
    vec4 hi = min(vec4(a1), f + SLICE);
    vec4 w = clamp((hi - lo) / (2.0 * SLICE), 0.0, 1.0);
    if (w.x + w.y + w.z + w.w <= 0.0) continue;
    // how far off it is met in the middle of what it takes of each
    vec4 m = clamp(0.5 * (lo + hi), a0, a1);
    vec4 n;
    if (e.y < 0.0) {
      vec4 q = far * sin(m);
      n = max(far * cos(m) - sqrt(max(vec4(0.0), e.x * e.x - q * q)), vec4(0.02));
    } else {
      vec4 gx = c.x * cos(m) + x.x * sin(m);
      vec4 gy = c.y * cos(m) + x.y * sin(m);
      gx += mix(vec4(1e-4), vec4(-1e-4), vec4(lessThan(gx, vec4(0.0))));
      gy += mix(vec4(1e-4), vec4(-1e-4), vec4(lessThan(gy, vec4(0.0))));
      n = max(max((-e.x * sign(gx) - o.x) / gx, (-e.y * sign(gy) - o.y) / gy), vec4(0.02));
    }
    vec4 t = vec4(h1 * h1) / (n * n + h1 * h1);
    if (h0 > 0.02) t -= vec4(h0 * h0) / (n * n + h0 * h0);
    took[k] = max(took[k], w * t);
  }
}
float skyLeft(float lies) {
  vec4 t = took[0] + took[1] + took[2] + took[3];
  return 1.0 - mix(0.74, 0.95, lies) * dot(t, vec4(0.0625)); // (a little always finds its way round; a wall also gets some from below)
}
// what a box hides of a light, in four upright strips of it: seen from p along dir (over the ground), el up, s half its
// size (radians), r away
vec4 covers(vec4 A, vec4 B, vec3 p, vec2 dir, float el, vec2 s, float r) {
  vec2 o = into(A, p.xz - A.xy);
  vec2 d = into(A, dir);
  // (most boxes are nowhere near the light's way: a circle round them says so at once)
  float R = B.y < 0.0 ? B.x : length(B.xy);
  float ahead = -dot(o, d);
  if (ahead < -R || abs(o.x * d.y - o.y * d.x) * cos(s.x) - ahead * sin(s.x) > R) return vec4(0.0);
  if (B.y < 0.0 ? dot(o, o) < B.x * B.x : abs(o.x) < B.x && abs(o.y) < B.y) return B.w > p.y ? vec4(1.0) : vec4(0.0);
  vec2 c, x;
  float a0, a1;
  outline(o, B.xy, c, x, a0, a1);
  // … as angles off the light's direction
  float off = atan(d.x * c.y - d.y * c.x, dot(d, c));
  a0 += off;
  a1 += off;
  vec4 at = vec4(-0.75, -0.25, 0.25, 0.75) * s.x;
  vec4 lo = max(vec4(a0), at - 0.25 * s.x);
  vec4 hi = min(vec4(a1), at + 0.25 * s.x);
  vec4 w = clamp((hi - lo) / (0.5 * s.x), 0.0, 1.0);
  if (w.x + w.y + w.z + w.w <= 0.0) return vec4(0.0);
  // where a ray in the middle of what's hidden goes in and out
  float m = clamp(0.0, max(a0, -s.x), min(a1, s.x));
  vec2 g = d * cos(m) + vec2(-d.y, d.x) * sin(m);
  g += vec2(g.x < 0.0 ? -1e-4 : 1e-4, g.y < 0.0 ? -1e-4 : 1e-4);
  vec2 t0 = (-B.xy * sign(g) - o) / g;
  vec2 t1 = (B.xy * sign(g) - o) / g;
  if (B.y < 0.0) {
    float b = dot(o, g);
    float q = sqrt(max(0.0, B.x * B.x - dot(o, o) + b * b));
    t0 = vec2(-b - q);
    t1 = vec2(-b + q);
  }
  float n = max(max(t0.x, t0.y), 0.03);
  float f = max(min(t1.x, t1.y), n + 0.03);
  if (n > r) return vec4(0.0);
  float top = B.w - p.y;
  float foot = B.z - p.y;
  float e1 = atan(top, top > 0.0 ? n : f);
  float e0 = foot <= 0.02 ? -1.6 : atan(foot, f);
  return w * clamp((min(e1, el + s.y) - max(e0, el - s.y)) / (2.0 * s.y), 0.0, 1.0);
}
// Is this pixel behind a book? (A little in from its outline: this picture is coarse, and is smoothed as it's laid on.)
bool behind(vec3 v) {
  for (int i = 0; i < boxes; i++) {
    vec4 A = boxA[i];
    vec4 B = boxB[i];
    if (B.y < 0.0 || B.x > 100.0) continue; // (a lamp; the boards themselves)
    vec3 o = vec3(into(A, eye.xz - A.xy), eye.y - 0.5 * (B.z + B.w));
    vec3 d = vec3(into(A, v.xz), v.y);
    vec3 e = vec3(B.xy, 0.5 * (B.w - B.z));
    e -= min(vec3(0.45), 0.4 * e);
    d += mix(vec3(1e-5), vec3(-1e-5), vec3(lessThan(d, vec3(0.0))));
    vec3 t0 = (-e * sign(d) - o) / d;
    vec3 t1 = (e * sign(d) - o) / d;
    if (min(t1.x, min(t1.y, t1.z)) > max(t0.x, max(t0.y, t0.z))) return true;
  }
  return false;
}
void main() {
  vec3 v = view();
  if (behind(v)) {
    outShare = vec4(0.5, 0.0, 0.0, 0.0);
    outMirror = vec4(0.0);
    return;
  }
  vec3 n;
  float lies;
  vec3 p = groundAt(v, n, lies);
  for (int k = 0; k < 4; k++) took[k] = vec4(0.0);
  // under a book it is as just beside it: no step there, which a small picture would show as teeth along its edge
  float touch = 1.0; // (a dark line where it touches, as wide as this picture can show)
  vec2 texel = fwidth(p.xz);
  if (lies > 0.5) for (int i = 0; i < boxes; i++) {
    vec4 A = boxA[i];
    vec4 B = boxB[i];
    if (B.y < 0.0 || abs(B.z - p.y) > 0.5) continue;
    vec2 o = into(A, p.xz - A.xy);
    vec2 d = B.xy - abs(o);
    float px = d.x < d.y ? dot(texel, abs(A.zw)) : dot(texel, abs(A.wz));
    touch = min(touch, smoothstep(-1.0, 1.0, length(max(-d, vec2(0.0))) / px - max(0.0, min(d.x, d.y)) / px));
    if (d.x <= 0.0 || d.y <= 0.0) continue;
    if (d.x < d.y) o.x = (o.x < 0.0 ? -1.0 : 1.0) * (B.x + 0.02);
    else o.y = (o.y < 0.0 ? -1.0 : 1.0) * (B.y + 0.02);
    p.xz = A.xy + vec2(o.x * A.z + o.y * A.w, o.y * A.z - o.x * A.w);
  }
  vec4 ok = vec4(0.0);
  vec4 of0 = vec4(0.0);
  vec4 of1 = vec4(0.0);
  vec3 d0 = flameP[0].xyz - p;
  vec3 d1 = flameP[1].xyz - p;
  float l0 = length(d0);
  float l1 = length(d1);
  bool has0 = flameC[0].x > 0.0;
  bool has1 = flameC[1].x + flameC[1].z > 0.0;
  float ek = asin(keyDir.y);
  vec2 ak = normalize(keyDir.xz);
  vec3 r = reflect(v, vec3(0.0, 1.0, 0.0));
  vec2 ar = normalize(r.xz);
  float er = asin(clamp(r.y, -1.0, 1.0));
  vec4 mir = vec4(0.0);
  for (int i = 0; i < boxes; i++) {
    vec4 A = boxA[i];
    vec4 B = boxB[i];
    if (lies > 0.5) {
      if (B.y < 0.0 && B.w - p.y < 1.1) continue; // (a lamp's foot: see the last step, where its edge can be crisp)
      hide(into(A, p.xz - A.xy), B.xy, B.z - p.y, B.w - p.y);
    }
    else {
      // on a wall close behind, a book stands out like a box on the ground
      float t = B.y < 0.0 ? B.x : B.y;
      vec2 e = vec2(abs(A.z) * B.x + abs(A.w) * t, 0.5 * (B.w - B.z));
      float dz = abs(A.w) * B.x + abs(A.z) * t;
      float gap = A.y - dz - p.z; // (a plank touches the wall)
      hide(vec2(p.x - A.x, p.y - 0.5 * (B.w + B.z)), e, gap > 0.6 ? gap : 0.0, A.y + dz - p.z);
    }
    // (books side by side each take their own part of a light: together all of it, with no chink between them)
    ok = min(vec4(1.0), ok + covers(A, B, p, ak, ek, vec2(0.33, 0.4), 1e4));
    // (a lamp's own foot, the round things here: see the last step, where its edge can be crisp)
    // On the wall behind them the books throw one broad soft shadow, as a full row does: no slips of light through the
    // chinks between them, or through the place the book you look at came out of.
    bool wall = lies < 0.5 && p.z < ground.x + 0.5; // (not on a board's front edge)
    vec4 C = wall && B.y > 0.0 && B.x < 100.0 ? vec4(B.xy + vec2(0.6, 0.6 + 6.0 * smoothstep(0.5, 1.0, abs(A.z))), B.zw) : B;
    if (has0 && B.y > 0.0) of0 = min(vec4(1.0), of0 + covers(A, C, p, normalize(d0.xz), atan(d0.y, length(d0.xz)), vec2(clamp((wall ? 5.0 : 2.2) * flameP[0].w / l0, 0.05, 0.5)), length(d0.xz)));
    if (has1 && B.y > 0.0) of1 = min(vec4(1.0), of1 + covers(A, beamOn > 0.5 ? B : C, p, normalize(d1.xz), atan(d1.y, length(d1.xz)), vec2(clamp((beamOn > 0.5 ? 1.0 : wall ? 5.0 : 2.2) * flameP[1].w / l1, 0.02, 0.5)), length(d1.xz)));
    if (ground.w > 0.0 && lies > 0.5) {
      float w = dot(covers(A, B, p, ar, er, ground.z > 0.5 ? vec2(0.06, 0.05) : vec2(0.14, 0.1), 1e4), vec4(0.25)); // (wood is less smooth than the paper sweep)
      mir += vec4(boxC[i] * w, w);
    }
  }
  float a = 1.0 + 0.18 * n.y;
  float c = max(0.0, dot(n, keyDir));
  // (against the same spot with nothing on it, in full day: the page's own colour)
  touch = mix(0.3, 1.0, touch);
  float sky = n.y < -0.5 ? 0.5 : skyLeft(lies) * touch; // (from below, a board has only what comes back up)
  float share = (dome.y * a * sky + key.y * c * touch * (1.0 - dot(ok, vec4(0.25)))) / (${DAY.dome[1]} * a + ${DAY.key[1]} * c);
  // (under a board the wall still has what the room's floor and furniture send back up)
  if (ground.z < 0.5 && n.z > 0.5 && lies < 0.5) for (int i = 0; i < ${FLOORS}; i++) if (p.y < floors[i] - 0.3) { float d = floors[i] - p.y; share += 0.15 * smoothstep(0.3, 6.0, d) * exp(-d / 30.0) * dot(ok, vec4(0.25)); }
  vec2 lamps = vec2(0.0);
  if (has0) lamps.x = softCos(dot(n, d0) / l0, 0.05) / (l0 * l0) * (1.0 - dot(of0, vec4(0.25))) * touch;
  if (has1) lamps.y = softCos(dot(n, d1) / l1, 0.05) / (l1 * l1) * (1.0 - dot(of1, vec4(0.25))) * touch;
  if (mir.a > 0.0) mir.rgb /= mir.a;
  // satin mirrors most at a grazing look
  mir.a = min(1.0, mir.a) * ground.w * pow(1.0 - abs(v.y), 5.0) * smoothstep(ground.y > 1e3 ? 34.0 : 1e3, 4.0, p.z - ground.x - ${SWEEP.toFixed(1)});
  outShare = vec4(share, lamps * 400.0, mir.a);
  outMirror = vec4(mir.rgb, 1.0);
}`;

/** GLSL (GLSL 3): the light on the ground or the wall at this pixel, off the small picture. */
const LAY = /* glsl */ `
uniform sampler2D tShare;
uniform vec4 feet[2];
${PAST_RIMS_GLSL}
${SOLE_GLSL}
vec3 stageLamps(vec4 s, vec3 p) {
  vec3 a = flameC[0] * (s.g / 400.0);
  vec3 b = flameC[1].x + flameC[1].z > 0.0 ? flameC[1] * (s.b / 400.0) * lampWay(p) : vec3(0.0);
  // (a wall in the sun is darker than a page in it)
  return beamOn > 0.5 ? folioLamp(a) + b * 0.74 : folioLamp(a + b);
}
`;

export class Stage {
  constructor(app) {
    this.app = app;
    const small = () => new THREE.WebGLRenderTarget(4, 4, { count: 2, type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
    this.fine = small();
    this.coarse = small(); // while the books rush past
    this.rush = false;
    const v4 = () => Array.from({ length: MAX }, () => new THREE.Vector4());
    this.uniforms = {
      ...roomLight,
      ...OPEN,
      unproject: { value: new THREE.Matrix4() },
      eye: { value: new THREE.Vector3() },
      floors: { value: [0, 0, 0] },
      ledge: { value: 0 },
      lips: { value: Array.from({ length: FLOORS }, () => new THREE.Vector2(-9, -9)) }, // where on the screen a board's front begins and ends
      ground: { value: new THREE.Vector4(-100, 100, 1, 0) },
      boxA: { value: v4() },
      boxB: { value: v4() },
      boxC: { value: Array.from({ length: MAX }, () => new THREE.Vector3()) },
      boxes: { value: 0 },
      tShare: { value: this.fine.textures[0] },
      tMirror: { value: this.fine.textures[1] },
      levels: { value: new THREE.Vector3(1, 1, 1) },
      black: { value: 0 },
      paint: { value: new THREE.Vector3(1, 1, 1) }, // the ground's own colour (linear)
      under: { value: new THREE.Vector3(1, 1, 1) }, // the page's background as it is now (as the screen has it)
      strength: { value: 1 },
    };
    const mat = (fragmentShader, more) => new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, uniforms: this.uniforms, vertexShader: QUAD, fragmentShader, depthTest: false, depthWrite: false, ...more });
    const geo = new THREE.PlaneGeometry(2, 2);
    this.pass = new THREE.Mesh(geo, mat(PASS));
    this.pass.frustumCulled = false;
    this.mesh = new THREE.Mesh(
      geo,
      mat(
        /* glsl */ `
layout(location = 0) out vec4 outColor;
${COMMON}
${ROOM_LIGHT_GLSL.replaceAll('texture2D', 'texture')}
${GROUND}
${LAY}
uniform sampler2D tMirror;
uniform vec3 paint;
uniform vec3 under;
uniform float strength;
uniform vec3 levels; // the tint of the day left in the room
uniform float black; // 1: a black ground, which shows nothing by day
uniform vec2 lips[${FLOORS}];
void main() {
  vec2 uv = vS * 0.5 + 0.5;
  if (ledge > 0.0) { // a board's edges are crisp, though the small picture isn't: look it up on this side of them
    float px = 0.8 / float(textureSize(tShare, 0).y);
    for (int i = 0; i < ${FLOORS}; i++) {
      vec2 d = uv.yy - lips[i];
      if (abs(d.x) < px) uv.y = lips[i].x + (d.x < 0.0 ? -px : px);
      if (abs(d.y) < px) uv.y = lips[i].y + (d.y < 0.0 ? -px : px);
    }
  }
  vec4 s = texture(tShare, uv);
  vec3 p = vec3(0.0);
  if (beamOn > 0.5 || shadeCone.x > -2.0 || feet[0].w + feet[1].w > 0.0) {
    vec3 n;
    float lies;
    p = groundAt(view(), n, lies);
    for (int i = 0; i < 2; i++) {
      float q = length(p.xz - feet[i].xz) / max(feet[i].w, 0.01);
      float k = pastRims(i, q);
      if (feet[i].w <= 0.0 || lies < 0.5 || abs(p.y - feet[i].y) > 0.5) continue;
      // (and its shadow by the window's light: the same round, moved over by its height)
      float over = length(p.xz + keyDir.xz / max(keyDir.y, 0.1) * soles[i].z * feet[i].w - feet[i].xz) / feet[i].w - soles[i].x;
      s.r *= 1.0 - there[i] * max(0.94 * underSole(soles[i], q), 0.34 * (1.0 - smoothstep(-0.9, 0.9, over)));
      if (i == 0) s.g *= k;
      else s.b *= k;
    }
  }
  vec3 lamps = stageLamps(s, p);
  vec3 day = levels * s.r * mix(vec3(0.95, 1.0, 1.06), vec3(1.0), smoothstep(0.35, 1.0, s.r)); // (cooler where the window's light doesn't reach)
  vec3 want = mix(paint * (day + lamps), vec3(0.03, 0.027, 0.023) * lamps, black) * (1.0 - s.a) + texture(tMirror, uv).rgb * (day + lamps) * s.a;
  want = folioEase(want);
  want = mix(want * 12.92, 1.055 * pow(max(want, vec3(1e-5)), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, want));
  // as a veil over the page: what it darkens, and what it adds
  vec3 r = mix(vec3(1.0), want / max(under, vec3(1e-3)), step(1e-3, under));
  float m = min(1.0, min(r.r, min(r.g, r.b)));
  vec3 add = max(vec3(0.0), want - under * m);
  float dither = (folioHash(gl_FragCoord.xy) - 0.5) / 255.0;
  float veil = 1.0 - m;
  outColor = vec4(add + step(0.002, dot(add, vec3(1.0))) * dither, veil + step(0.002, veil) * dither) * strength;
}`,
        // (the first thing drawn, before the books: a veil, though it goes with the solid things)
        { blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor },
      ),
    );
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = -10;
    this.cam = new THREE.Camera();
    this.stale = true;
  }

  /** How much of it is there: 1 on the shelf … 0 for a book lying open on the table. */
  set strength(k) {
    this.uniforms.strength.value = k;
    this.mesh.visible = k > 0.004;
  }

  /** The books rush past, too fast to see how fine their shade on the ground is: half as fine will do. */
  set rushing(on) {
    if (on === this.rush) return;
    this.rush = on;
    this.stale = true;
  }

  /** The books: [{ x, z, yaw, w, t (half its width and thickness; -1: it's round), y0, y1, color }] in the room's units. */
  lay(books) {
    const u = this.uniforms;
    const n = Math.min(MAX, books.length);
    for (let i = 0; i < n; i++) {
      const b = books[i];
      u.boxA.value[i].set(b.x, b.z, Math.cos(b.yaw), Math.sin(b.yaw));
      u.boxB.value[i].set(b.w, b.t, b.y0, b.y1);
      u.boxC.value[i].set(b.color.r, b.color.g, b.color.b);
    }
    u.boxes.value = n;
    this.stale = true;
  }

  /** What they stand on. rows: the visible shelves' heights; back, front: from the wall to the boards' front edge; ledge: how thick boards of the wall's own are. */
  stand({ rows, sweep, back, front, mirror, ledge = 0 }) {
    const u = this.uniforms;
    u.ledge.value = ledge;
    u.floors.value = [0, 1, 2].map((i) => rows[i] ?? -1e4);
    if (sweep) u.ground.value.set(back - SWEEP, 1e4, 1, mirror);
    else u.ground.value.set(back, front, 0, mirror);
    this.stale = true;
  }

  render(renderer, camera) {
    if (!this.mesh.visible) return;
    const u = this.uniforms;
    this.app.palette.under(u);
    u.levels.value.copy(roomLight.dome.value).divide(_day.set(...DAY.dome)).divideScalar(roomLight.dome.value.y / DAY.dome[1] || 1);
    if (!this.stale) return;
    this.stale = false;
    const { width, height } = renderer.domElement;
    const small = this.rush ? this.coarse : this.fine;
    const w = Math.max(64, Math.round(Math.min(720, width / 4) / (this.rush ? 2 : 1)));
    const h = Math.max(64, Math.round((w * height) / width));
    if (small.width !== w || small.height !== h) small.setSize(w, h);
    [u.tShare.value, u.tMirror.value] = small.textures;
    camera.updateMatrixWorld();
    u.unproject.value.multiplyMatrices(camera.matrixWorld, camera.projectionMatrixInverse);
    u.eye.value.copy(camera.position);
    if (u.ground.value.z < 0.5) {
      u.lips.value.forEach((l, i) => {
        const y = (k) => _day.set(camera.position.x, u.floors.value[i] - k, u.ground.value.y).project(camera).y * 0.5 + 0.5;
        l.set(y(0), y(u.ledge.value));
      });
    }
    const was = renderer.getRenderTarget();
    renderer.setRenderTarget(small);
    renderer.render(this.pass, this.cam);
    renderer.setRenderTarget(was);
  }

  dispose() {
    this.fine.dispose();
    this.coarse.dispose();
  }
}
const _day = new THREE.Vector3();
