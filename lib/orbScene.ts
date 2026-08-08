/* ==================================================================
   lib/orbScene.ts

   The Three.js scene: layered wireframe shells, a spiral inner core,
   floating code-text sprites, orbiting debris, dust particles, scan
   rings, and a bloom + chromatic-aberration post-processing stack.

   Everything voice/hand control touches lives on `OrbScene.state`,
   which the render loop reads every frame — so callers never need to
   reach into Three.js internals directly.
   ================================================================== */

import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';

// ---- A tiny custom shader for the chromatic-aberration pass ---------
// Splits the R/B channels apart radially from the screen center, a
// cheap but effective "energy field" distortion look.
const ChromaticAberrationShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    amount: { value: 0.0022 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float amount;
    varying vec2 vUv;
    void main() {
      vec2 dir = vUv - 0.5;
      float r = texture2D(tDiffuse, vUv - dir * amount).r;
      float g = texture2D(tDiffuse, vUv).g;
      float b = texture2D(tDiffuse, vUv + dir * amount).b;
      gl_FragColor = vec4(r, g, b, 1.0);
    }
  `,
};

export interface OrbState {
  speedMultiplier: number; // multiplies every rotation speed (0 = frozen)
  paused: boolean;
  targetZoom: number; // camera.position.z eases toward this value
  pulseIntensity: number;
  colorHex: number;
  particleDensity: 'more' | 'less' | 'normal';
}

// Renders a short string of "code" characters onto a canvas texture so
// it can be used as a THREE.Sprite — the floating code-text fragments.
function makeCodeTextTexture(text: string): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 64;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = 'rgba(0,0,0,0)';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.font = '28px monospace';
  ctx.fillStyle = '#4bf5ff';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 8, 32);
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

const CODE_FRAGMENTS = [
  '0x4A2F', '10110', 'ULTRON', 'CORE_OK', '0xFF3B', 'SYNC://', '#4bf5ff',
  'while(1)', 'AI.exec', '01001', 'grid.scan', 'node[7]', '{orb}', '<atom/>',
];

export class OrbScene {
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private composer: EffectComposer;
  private chromaPass: ShaderPass;

  private orb = new THREE.Group();
  private shells: THREE.Mesh[] = [];
  private rings: THREE.Mesh[] = [];
  private core: THREE.Mesh;
  private glow: THREE.Mesh;
  private spiral: THREE.Line;
  private particles: THREE.Points;
  private dust: THREE.Points;
  private stars: THREE.Points;
  private codeSprites: THREE.Sprite[] = [];

  private particleGeo!: THREE.BufferGeometry;
  private particleRadii!: Float32Array;
  private particleAngles!: Float32Array;
  private particleSpeeds!: Float32Array;
  private particleTilts!: Float32Array;
  private readonly PARTICLE_COUNT = 600;

  private clock = new THREE.Clock();
  private rafId: number | null = null;
  private disposed = false;

  /** Externally-mutable state: voice/hand control writes here. */
  public state: OrbState = {
    speedMultiplier: 1,
    paused: false,
    targetZoom: 9,
    pulseIntensity: 1,
    colorHex: 0x4bf5ff,
    particleDensity: 'normal',
  };

  /** Manual rotation velocity, driven by mouse-drag OR hand-pinch-spin. */
  public rotationVelocity = { x: 0, y: 0 };

  constructor(private canvas: HTMLCanvasElement) {
    this.scene = new THREE.Scene();

    this.camera = new THREE.PerspectiveCamera(
      50,
      canvas.clientWidth / canvas.clientHeight || 1,
      0.1,
      1000
    );
    this.camera.position.set(0, 0, 9);

    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);

    // ---- Lighting ----
    this.scene.add(new THREE.AmbientLight(0x224455, 1.2));
    const coreLight = new THREE.PointLight(0x4bf5ff, 6, 25);
    this.scene.add(coreLight);
    const rimLight = new THREE.PointLight(0xff3b3b, 1.5, 30);
    rimLight.position.set(6, 4, -6);
    this.scene.add(rimLight);
    this.coreLight = coreLight;

    this.scene.add(this.orb);

    // ---- Layered wireframe shells ----
    const shellConfigs = [
      { radius: 1.6, detail: 1, speed: 0.15 },
      { radius: 2.1, detail: 1, speed: -0.1 },
      { radius: 2.7, detail: 2, speed: 0.06 },
    ];
    for (const cfg of shellConfigs) {
      const geo = new THREE.IcosahedronGeometry(cfg.radius, cfg.detail);
      const mat = new THREE.MeshBasicMaterial({
        color: 0x4bf5ff,
        wireframe: true,
        transparent: true,
        opacity: 0.55,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.userData.speed = cfg.speed;
      this.shells.push(mesh);
      this.orb.add(mesh);
    }

    // ---- Glowing inner core (+ soft outer glow) ----
    this.core = new THREE.Mesh(
      new THREE.SphereGeometry(0.9, 32, 32),
      new THREE.MeshBasicMaterial({
        color: 0x4bf5ff,
        transparent: true,
        opacity: 0.9,
        blending: THREE.AdditiveBlending,
      })
    );
    this.orb.add(this.core);

    this.glow = new THREE.Mesh(
      new THREE.SphereGeometry(1.3, 32, 32),
      new THREE.MeshBasicMaterial({
        color: 0x4bf5ff,
        transparent: true,
        opacity: 0.15,
        blending: THREE.AdditiveBlending,
        side: THREE.BackSide,
      })
    );
    this.orb.add(this.glow);

    // ---- Spiral inner core line (the "spiral inner core" flourish) ----
    const spiralPoints: THREE.Vector3[] = [];
    for (let i = 0; i <= 400; i++) {
      const t = i / 400;
      const angle = t * Math.PI * 10;
      const r = 0.15 + t * 0.65;
      spiralPoints.push(
        new THREE.Vector3(Math.cos(angle) * r, (t - 0.5) * 1.4, Math.sin(angle) * r)
      );
    }
    const spiralGeo = new THREE.BufferGeometry().setFromPoints(spiralPoints);
    const spiralMat = new THREE.LineBasicMaterial({
      color: 0x4bf5ff,
      transparent: true,
      opacity: 0.6,
    });
    this.spiral = new THREE.Line(spiralGeo, spiralMat);
    this.orb.add(this.spiral);

    // ---- Scan rings ----
    [3.4, 4.0].forEach((r, i) => {
      const ring = new THREE.Mesh(
        new THREE.TorusGeometry(r, 0.01, 8, 128),
        new THREE.MeshBasicMaterial({ color: 0xff3b3b, transparent: true, opacity: 0.35 })
      );
      ring.rotation.x = Math.PI / 2 + i * 0.4;
      ring.rotation.y = i * 0.6;
      ring.userData.speed = 0.2 + i * 0.1;
      this.rings.push(ring);
      this.orb.add(ring);
    });

    // ---- Orbiting particle debris ----
    this.particleRadii = new Float32Array(this.PARTICLE_COUNT);
    this.particleAngles = new Float32Array(this.PARTICLE_COUNT);
    this.particleSpeeds = new Float32Array(this.PARTICLE_COUNT);
    this.particleTilts = new Float32Array(this.PARTICLE_COUNT);
    const positions = new Float32Array(this.PARTICLE_COUNT * 3);
    for (let i = 0; i < this.PARTICLE_COUNT; i++) {
      const radius = 3.2 + Math.random() * 2.5;
      const angle = Math.random() * Math.PI * 2;
      const tilt = (Math.random() - 0.5) * Math.PI;
      this.particleRadii[i] = radius;
      this.particleAngles[i] = angle;
      this.particleSpeeds[i] = 0.05 + Math.random() * 0.15;
      this.particleTilts[i] = tilt;
      positions[i * 3] = Math.cos(angle) * radius;
      positions[i * 3 + 1] = Math.sin(tilt) * radius * 0.3;
      positions[i * 3 + 2] = Math.sin(angle) * radius;
    }
    this.particleGeo = new THREE.BufferGeometry();
    this.particleGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    this.particleMat = new THREE.PointsMaterial({
      color: 0x4bf5ff,
      size: 0.035,
      transparent: true,
      opacity: 0.8,
      blending: THREE.AdditiveBlending,
    });
    this.particles = new THREE.Points(this.particleGeo, this.particleMat);
    this.orb.add(this.particles);

    // ---- Floating code-text sprites ----
    for (let i = 0; i < 14; i++) {
      const tex = makeCodeTextTexture(CODE_FRAGMENTS[i % CODE_FRAGMENTS.length]);
      const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, opacity: 0.7 });
      const sprite = new THREE.Sprite(mat);
      const radius = 4.3 + Math.random() * 1.5;
      const angle = Math.random() * Math.PI * 2;
      const height = (Math.random() - 0.5) * 4;
      sprite.position.set(Math.cos(angle) * radius, height, Math.sin(angle) * radius);
      sprite.scale.set(1.1, 0.28, 1);
      sprite.userData.orbitRadius = radius;
      sprite.userData.orbitAngle = angle;
      sprite.userData.orbitSpeed = 0.03 + Math.random() * 0.05;
      sprite.userData.height = height;
      this.codeSprites.push(sprite);
      this.orb.add(sprite);
    }

    // ---- Background dust (scene-level, doesn't spin with the orb) ----
    const DUST_COUNT = 400;
    const dustPositions = new Float32Array(DUST_COUNT * 3);
    for (let i = 0; i < DUST_COUNT; i++) {
      dustPositions[i * 3] = (Math.random() - 0.5) * 30;
      dustPositions[i * 3 + 1] = (Math.random() - 0.5) * 30;
      dustPositions[i * 3 + 2] = (Math.random() - 0.5) * 30;
    }
    const dustGeo = new THREE.BufferGeometry();
    dustGeo.setAttribute('position', new THREE.BufferAttribute(dustPositions, 3));
    this.dust = new THREE.Points(
      dustGeo,
      new THREE.PointsMaterial({
        color: 0x4bf5ff,
        size: 0.02,
        transparent: true,
        opacity: 0.25,
        blending: THREE.AdditiveBlending,
      })
    );
    this.scene.add(this.dust);

    // ---- Distant starfield ----
    const STAR_COUNT = 500;
    const starPositions = new Float32Array(STAR_COUNT * 3);
    for (let i = 0; i < STAR_COUNT; i++) {
      const r = 40 + Math.random() * 60;
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(2 * Math.random() - 1);
      starPositions[i * 3] = r * Math.sin(phi) * Math.cos(theta);
      starPositions[i * 3 + 1] = r * Math.sin(phi) * Math.sin(theta);
      starPositions[i * 3 + 2] = r * Math.cos(phi);
    }
    const starGeo = new THREE.BufferGeometry();
    starGeo.setAttribute('position', new THREE.BufferAttribute(starPositions, 3));
    this.stars = new THREE.Points(
      starGeo,
      new THREE.PointsMaterial({ color: 0xffffff, size: 0.06, transparent: true, opacity: 0.5 })
    );
    this.scene.add(this.stars);

    // ---- Post-processing: bloom + chromatic aberration ----
    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));

    const bloom = new UnrealBloomPass(
      new THREE.Vector2(canvas.clientWidth, canvas.clientHeight),
      1.1, // strength
      0.6, // radius
      0.15 // threshold
    );
    this.composer.addPass(bloom);

    this.chromaPass = new ShaderPass(ChromaticAberrationShader);
    this.composer.addPass(this.chromaPass);
  }

  private coreLight: THREE.PointLight;
  private particleMat!: THREE.PointsMaterial;

  /** Re-tints every color-based material at once. */
  applyColor(hex: number) {
    this.state.colorHex = hex;
    (this.core.material as THREE.MeshBasicMaterial).color.setHex(hex);
    (this.glow.material as THREE.MeshBasicMaterial).color.setHex(hex);
    this.particleMat.color.setHex(hex);
    this.coreLight.color.setHex(hex);
    (this.spiral.material as THREE.LineBasicMaterial).color.setHex(hex);
    this.shells.forEach((s) => (s.material as THREE.MeshBasicMaterial).color.setHex(hex));
  }

  setParticleDensity(density: 'more' | 'less' | 'normal') {
    this.state.particleDensity = density;
    this.particleMat.size = density === 'more' ? 0.05 : density === 'less' ? 0.02 : 0.035;
    this.particleMat.opacity = density === 'more' ? 1 : density === 'less' ? 0.4 : 0.8;
  }

  reset() {
    this.state.speedMultiplier = 1;
    this.state.paused = false;
    this.state.targetZoom = 9;
    this.state.pulseIntensity = 1;
    this.applyColor(0x4bf5ff);
    this.setParticleDensity('normal');
  }

  resize(width: number, height: number) {
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
    this.composer.setSize(width, height);
  }

  screenshotDataURL(): string {
    this.composer.render();
    return this.renderer.domElement.toDataURL('image/png');
  }

  start() {
    const animate = () => {
      if (this.disposed) return;
      this.rafId = requestAnimationFrame(animate);
      const elapsed = this.clock.getElapsedTime();
      const rawDelta = this.clock.getDelta();
      const delta = this.state.paused ? 0 : rawDelta * this.state.speedMultiplier;

      this.camera.position.z += (this.state.targetZoom - this.camera.position.z) * 0.08;

      this.shells.forEach((mesh) => {
        mesh.rotation.y += (mesh.userData.speed as number) * delta;
        mesh.rotation.x += (mesh.userData.speed as number) * 0.4 * delta;
      });

      this.rings.forEach((ring) => {
        ring.rotation.z += (ring.userData.speed as number) * delta;
      });

      this.spiral.rotation.y -= 0.25 * delta;

      const pulse = 1 + Math.sin(elapsed * 2.5) * 0.06 * this.state.pulseIntensity;
      this.core.scale.setScalar(pulse);
      this.glow.scale.setScalar(pulse * 1.05);

      const pos = this.particleGeo.attributes.position.array as Float32Array;
      for (let i = 0; i < this.PARTICLE_COUNT; i++) {
        this.particleAngles[i] += this.particleSpeeds[i] * delta;
        const r = this.particleRadii[i];
        const a = this.particleAngles[i];
        const tilt = this.particleTilts[i];
        pos[i * 3] = Math.cos(a) * r;
        pos[i * 3 + 1] = Math.sin(tilt) * r * 0.3;
        pos[i * 3 + 2] = Math.sin(a) * r;
      }
      this.particleGeo.attributes.position.needsUpdate = true;

      this.codeSprites.forEach((sprite) => {
        sprite.userData.orbitAngle += sprite.userData.orbitSpeed * delta;
        const r = sprite.userData.orbitRadius;
        const a = sprite.userData.orbitAngle;
        sprite.position.set(Math.cos(a) * r, sprite.userData.height, Math.sin(a) * r);
        sprite.lookAt(this.camera.position);
      });

      this.dust.rotation.y += 0.01 * delta;
      this.dust.rotation.x += 0.004 * delta;
      this.stars.rotation.y += 0.002 * delta;

      this.orb.rotation.y += this.rotationVelocity.y;
      this.orb.rotation.x += this.rotationVelocity.x;
      this.rotationVelocity.x *= 0.92;
      this.rotationVelocity.y *= 0.92;

      if (Math.abs(this.rotationVelocity.y) < 0.0005 && !this.state.paused) {
        this.orb.rotation.y += 0.05 * delta;
      }

      this.composer.render();
    };
    animate();
  }

  dispose() {
    this.disposed = true;
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    this.renderer.dispose();
  }
}
