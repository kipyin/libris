// The loupe: a lens in a brass rim, held over the page. What it shows is no blown-up picture of the screen: the few
// centimetres under it are looked at once more, from twice as near, and bent the way a thick lens bends them (more toward
// its edge, and there each colour a little differently). The rim and the glass mirror the room like everything of brass or
// glass here (room.js), and it throws a soft shadow on the page.

import * as THREE from 'three';
import { COMMON } from './bookmats.js';
import { roomUniforms, ROOM_GLSL } from './room.js';
import { roomLight } from './roomlight.js';

const NEAR = 2; // how much nearer it brings things
const EDGE = 1.55; // how far out its edge looks, of what a flat window that size would show
const RIM = 0.105; // the rim's width, of the glass's radius
const SPREAD = 1.42; // the square it is drawn on, with room for its shadow

const VERT = /* glsl */ `
uniform vec2 at;
uniform vec2 size;
varying vec2 q; // from its middle, in radii of the glass
void main() {
  q = position.xy * ${SPREAD.toFixed(2)};
  gl_Position = vec4(at + position.xy * size, 0.0, 1.0);
}`;

const FRAG = /* glsl */ `
varying vec2 q;
${COMMON}
${ROOM_GLSL}
uniform sampler2D seen;
uniform vec3 under; // the page's background, where nothing is drawn
uniform vec2 shade; // where its shadow falls
uniform vec3 sheet; // the light the page under it gives back
uniform vec4 toFlame[2]; // the way to either flame, and how large it looks from here
uniform vec3 flame[2]; // the light each throws here
/** What polished brass or glass facing n shows of the room, the page it is held over and the flames beside it. */
vec3 mirrored(vec3 n, float rough, float sharp) {
  vec3 R = reflect(vec3(0.0, 0.0, -1.0), n);
  vec3 c = mix(folioRoomEnv(R, rough), sheet, 0.85 * smoothstep(0.15, -0.55, R.z));
  for (int i = 0; i < 2; i++) {
    float w = toFlame[i].w + sharp;
    c += flame[i] * 0.5 / (w * w) * exp((dot(R, toFlame[i].xyz) - 1.0) / (w * w));
  }
  return c;
}
vec4 look(vec2 dir, float s) {
  return texture2D(seen, 0.5 + 0.5 * dir * s);
}
void main() {
  float r = length(q);
  vec2 dir = q / max(r, 1e-4);
  float aa = fwidth(r);
  const float OUT = 1.0 + ${RIM};
  // on the page beside it
  float away = length(q - shade);
  float dark = 0.34 * exp(-pow((away - 1.05) / 0.115, 2.0)) + 0.13 * smoothstep(1.2, 0.9, away);
  vec4 c = vec4(0.0, 0.0, 0.0, dark * smoothstep(${SPREAD.toFixed(2)}, 1.25, r));
  if (r < OUT + aa) {
    vec3 body;
    if (r < 1.0) {
      // through the glass
      float s = r * (1.0 + 0.09 * r * r + ${(EDGE - 1.09).toFixed(3)} * pow(r, 9.0)) / ${EDGE.toFixed(2)};
      float split = 0.011 * r * r * r * r;
      vec4 g = look(dir, s);
      vec4 a = look(dir, s * (1.0 - split));
      vec4 b = look(dir, s * (1.0 + split));
      body = vec3(a.r + under.r * (1.0 - a.a), g.g + under.g * (1.0 - g.a), b.b + under.b * (1.0 - b.a));
      body *= 1.0 - 0.55 * pow(r, 18.0);
      vec3 n = normalize(vec3(q * 0.42, 1.0)); // its face, a shallow dome
      float f = 0.035 + 0.5 * pow(1.0 - n.z, 3.0);
      body = 1.0 - (1.0 - body) * (1.0 - folioOut(mirrored(n, 0.05, 0.03) * f));
    } else {
      // the rim: a narrow lip that holds the glass, and a round band, milled along its outside
      float t = (r - 1.0) / ${RIM};
      float lip = 1.0 - smoothstep(0.2, 0.2 + aa / ${RIM}, t);
      float across = mix((t - 0.6) / 0.42, -0.75 + 1.5 * t / 0.2, lip);
      float turn = atan(q.y, q.x) * 150.0;
      float mill = (1.0 - lip) * smoothstep(0.62, 0.74, t);
      vec3 n = vec3(dir * clamp(across, -0.97, 0.97), 0.0);
      n.xy += vec2(-dir.y, dir.x) * mill * 0.55 * sin(turn) * smoothstep(1.4, 0.7, fwidth(turn));
      n.z = sqrt(max(0.06, 1.0 - dot(n.xy, n.xy)));
      n = normalize(n);
      vec3 brass = vec3(0.79, 0.56, 0.26);
      body = brass * (1.05 * mirrored(n, 0.2, 0.16) + 0.16 * roomDome);
      body *= mix(1.0, 0.35, exp(-pow((t - 0.2) / 0.05, 2.0))) * mix(1.0, 0.55, smoothstep(0.86, 1.0, t)) * mix(0.55, 1.0, smoothstep(0.0, 0.07, t));
      body = folioOut(body);
    }
    c = mix(c, vec4(body, 1.0), 1.0 - smoothstep(OUT - aa, OUT + aa, r));
    if (r < 1.0) c = vec4(body, 1.0);
  }
  gl_FragColor = c;
}`;

const _p = new THREE.Vector3();
const _d = new THREE.Vector3();

export class Loupe {
  constructor() {
    this.enabled = false;
    this.at = new THREE.Vector2(); // where it is (CSS px)
    this.target = new THREE.Vector2();
    this.rt = new THREE.WebGLRenderTarget(4, 4, { samples: 4, type: THREE.UnsignedByteType });
    this.mat = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: {
        ...roomUniforms,
        seen: { value: this.rt.texture },
        under: { value: new THREE.Vector3(1, 1, 1) },
        at: { value: new THREE.Vector2() },
        size: { value: new THREE.Vector2() },
        shade: { value: new THREE.Vector2(0.1, -0.15) },
        sheet: { value: new THREE.Vector3() },
        toFlame: { value: [new THREE.Vector4(0, 0, 1, 1), new THREE.Vector4(0, 0, 1, 1)] },
        flame: { value: [new THREE.Vector3(), new THREE.Vector3()] },
      },
      depthTest: false,
      depthWrite: false,
      transparent: true,
      premultipliedAlpha: true,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
    });
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.mat);
    quad.frustumCulled = false;
    this.scene = new THREE.Scene();
    this.scene.add(quad);
    this.cam = new THREE.Camera();
  }

  setSize(w, h, dpr, maxTex) {
    this.w = w;
    this.h = h;
    this.radius = Math.round(Math.min(w, h) * 0.245);
    // as fine in the middle as the screen itself
    const px = Math.min(1344, maxTex, Math.round(2 * EDGE * this.radius * dpr));
    this.rt.setSize(px, px);
  }

  /** Put it over a point (CSS px); now: at once. */
  point(x, y, now = false) {
    this.target.set(x, y);
    if (now) this.at.copy(this.target);
  }

  /** Is a touch on it? */
  holds(x, y) {
    return Math.hypot(x - this.at.x, y - this.at.y) < this.radius * (1 + RIM);
  }

  update(dt) {
    const d = this.at.distanceTo(this.target);
    if (d < 0.05) return false;
    this.at.lerp(this.target, 1 - Math.exp(-dt * 24));
    return true;
  }

  /** What light there is where it hangs: a little in front of the page, which lies about z away from the room's middle. */
  light(camera, z) {
    const u = this.mat.uniforms;
    const here = _p.set((this.at.x / this.w) * 2 - 1, 1 - (this.at.y / this.h) * 2, 0.5).unproject(camera).sub(camera.position);
    here.multiplyScalar((z - camera.position.z) / here.z).add(camera.position);
    const { dome, key, keyDir, flameP, flameC } = roomLight;
    const page = u.sheet.value.copy(key.value).multiplyScalar(Math.max(0, keyDir.value.z)).add(dome.value);
    for (let i = 0; i < 2; i++) {
      const P = flameP.value[i];
      const d = _d.set(P.x, P.y, P.z).sub(here);
      const l = Math.max(1, d.length());
      d.divideScalar(l);
      u.toFlame.value[i].set(d.x, d.y, d.z, Math.min(0.5, P.w / l));
      u.flame.value[i].copy(flameC.value[i]).divideScalar(l * l);
      page.addScaledVector(u.flame.value[i], Math.max(0, d.z));
    }
    page.multiplyScalar(0.8);
  }

  /** Over the finished screen. bg: the page's background, as the screen has it; z: where the book lies. */
  render(renderer, scene, camera, bg, z) {
    const { w, h, radius, at } = this;
    const u = this.mat.uniforms;
    const half = (EDGE * radius) / NEAR;
    camera.setViewOffset(w, h, at.x - half, at.y - half, 2 * half, 2 * half);
    const clear = renderer.getClearAlpha();
    renderer.setRenderTarget(this.rt);
    renderer.setClearAlpha(0);
    renderer.clear();
    renderer.render(scene, camera);
    renderer.setRenderTarget(null);
    renderer.setClearAlpha(clear);
    camera.clearViewOffset();
    u.at.value.set((at.x / w) * 2 - 1, 1 - (at.y / h) * 2);
    u.size.value.set((2 * SPREAD * radius) / w, (2 * SPREAD * radius) / h);
    u.under.value.copy(bg);
    this.light(camera, z);
    // its shadow falls away from where the light comes in
    const k = _p.copy(roomUniforms.roomKeyDir.value).multiplyScalar(roomLight.key.value.y);
    for (let i = 0; i < 2; i++) k.addScaledVector(_d.copy(u.toFlame.value[i]), u.flame.value[i].y);
    k.z = Math.max(0.5 * k.length(), k.z, 1e-3);
    u.shade.value.set(-k.x / k.z, -k.y / k.z).multiplyScalar(0.16).clampLength(0.05, 0.22);
    const auto = renderer.autoClear;
    renderer.autoClear = false;
    renderer.render(this.scene, this.cam);
    renderer.autoClear = auto;
  }
}
