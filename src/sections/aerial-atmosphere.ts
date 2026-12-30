import { clamp, smoothstep } from '../lib/carousel';
import { scheduleIdle } from '../lib/dom';

interface CloudSpritePair { cloud: HTMLImageElement; shadow: HTMLImageElement; }

interface CloudActor {
  sprite: number; x: number; y: number; scale: number; vx: number; vy: number;
  alpha: number; shAlpha: number; drawX: number; drawY: number; drawW: number; drawH: number;
}

interface EagleActor {
  x: number; y: number; angle: number; speed: number; curveFreq: number;
  curveAmp: number; phase: number; span: number; cycle: number; age: number; bank: number; flap: number;
}

export interface AtmosphereRunner {
  setRunning(next: boolean): void;
  resize(): void;
  setRailParallax?(parallaxPctX: number, parallaxPctY: number, isNearActive: boolean): void;
  setReducedMotion(reduced: boolean): void;
}

function stepEagle(eagle: EagleActor, dt: number): boolean {
  eagle.age += dt;
  const turnRate = Math.sin(eagle.age * eagle.curveFreq + eagle.phase) * eagle.curveAmp;
  eagle.bank = clamp(turnRate * 4.2, -0.34, 0.34);
  eagle.angle += turnRate * dt;

  const cyclePos = (eagle.age % eagle.cycle) / eagle.cycle;
  let flap = 0, thrust = 1;
  if (cyclePos < 0.19) {
    const u = cyclePos / 0.19;
    flap = Math.sin(u * Math.PI * 4) * Math.sin(u * Math.PI);
    thrust = 1 + Math.max(0, flap) * 0.14;
  }
  eagle.flap = flap;
  eagle.x += Math.cos(eagle.angle) * eagle.speed * thrust * dt;
  eagle.y += Math.sin(eagle.angle) * eagle.speed * thrust * dt;
  return eagle.x >= -0.1 && eagle.x <= 1.1 && eagle.y >= -0.14 && eagle.y <= 1.14;
}

function spawnEagle(prewarmSec?: number): EagleActor {
  const fromLeft = prewarmSec !== undefined ? false : Math.random() < 0.5;
  const eagle: EagleActor = {
    x: fromLeft ? -0.05 : 1.05,
    y: prewarmSec !== undefined ? 0.36 : 0.18 + Math.random() * 0.6,
    angle: (fromLeft ? 0 : Math.PI) - 0.22 + Math.random() * 0.44,
    speed: 0.025 + Math.random() * 0.006,
    curveFreq: 0.16 + Math.random() * 0.08,
    curveAmp: (Math.random() < 0.5 ? 1 : -1) * (0.045 + Math.random() * 0.025),
    phase: Math.random() * Math.PI * 2,
    span: 10.2 + Math.random() * 1.4,
    cycle: 9.5 + Math.random() * 3.5,
    age: 0, bank: 0, flap: 0,
  };
  if (prewarmSec) {
    for (let s = 0, steps = Math.round(prewarmSec * 20); s < steps; s++) stepEagle(eagle, 0.05);
  }
  return eagle;
}

function drawTopDownEagle(
  ctx: CanvasRenderingContext2D,
  x: number, y: number, angle: number, span: number, flap: number, bank: number, opacity: number,
): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);

  const fore = 1 - 0.19 * Math.abs(flap);
  const sweep = flap < 0 ? -flap * span * 0.11 : -flap * span * 0.04;
  const halfBase = span * 0.5;
  const rHalf = halfBase * fore * (1 + bank * 0.3);
  const lHalf = halfBase * fore * (1 - bank * 0.3);
  const leadX = span * 0.11;
  const trailX = leadX - span * 0.19;
  const tips: readonly [number, number][] = [
    [leadX - sweep * 0.4, 0.84],
    [leadX - span * 0.03 - sweep, 1],
    [leadX - span * 0.065 - sweep * 0.85, 0.9],
    [leadX - span * 0.1 - sweep, 0.99],
    [leadX - span * 0.13 - sweep * 0.85, 0.87],
    [trailX + span * 0.02 - sweep * 0.9, 0.93],
  ];

  ctx.beginPath();
  ctx.moveTo(span * 0.24, 0);
  ctx.quadraticCurveTo(span * 0.2, span * 0.036, span * 0.13, span * 0.045);
  ctx.quadraticCurveTo(leadX + span * 0.02, rHalf * 0.5, tips[0]![0], rHalf * tips[0]![1]);
  for (let i = 1; i < tips.length; i++) ctx.lineTo(tips[i]![0], rHalf * tips[i]![1]);
  ctx.quadraticCurveTo(trailX - span * 0.03, rHalf * 0.52, trailX + span * 0.02, span * 0.065);
  ctx.lineTo(-span * 0.26, span * 0.095);
  ctx.quadraticCurveTo(-span * 0.3, 0, -span * 0.26, -span * 0.095);
  ctx.lineTo(trailX + span * 0.02, -span * 0.065);
  ctx.quadraticCurveTo(trailX - span * 0.03, -lHalf * 0.52, tips[5]![0], -lHalf * tips[5]![1]);
  for (let i = 4; i >= 0; i--) ctx.lineTo(tips[i]![0], -lHalf * tips[i]![1]);
  ctx.quadraticCurveTo(leadX + span * 0.02, -lHalf * 0.5, span * 0.13, -span * 0.045);
  ctx.quadraticCurveTo(span * 0.2, -span * 0.036, span * 0.24, 0);
  ctx.closePath();

  const grad = ctx.createLinearGradient(0, -halfBase, 0, halfBase);
  grad.addColorStop(0, `rgba(42, 34, 28, ${(0.92 * opacity).toFixed(3)})`);
  grad.addColorStop(clamp(0.46 + bank * 0.35, 0.15, 0.85), `rgba(88, 68, 52, ${(0.94 * opacity).toFixed(3)})`);
  grad.addColorStop(1, `rgba(36, 29, 24, ${(0.92 * opacity).toFixed(3)})`);
  ctx.fillStyle = grad;
  ctx.fill();

  ctx.fillStyle = `rgba(148, 122, 96, ${(0.45 * opacity).toFixed(3)})`;
  ctx.beginPath();
  ctx.ellipse(span * 0.08, 0, span * 0.075, span * 0.028, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

const isReady = (img: HTMLImageElement) => img.complete && img.naturalWidth > 0;

function loadSprite(src: string, onLoad: () => void): HTMLImageElement {
  const img = new Image();
  img.decoding = 'async';
  img.addEventListener('load', onLoad, { once: true });
  img.src = src;
  return img;
}

export function createAerialAtmosphere(
  cardEl: HTMLElement,
  imgEl: HTMLImageElement | null,
  canvasEl: HTMLCanvasElement,
  initialReduced: boolean,
): AtmosphereRunner | null {
  const ctx = canvasEl.getContext('2d');
  if (!ctx) return null;

  let reducedMotion = initialReduced;
  let sprites: CloudSpritePair[] | null = null;
  let w = 1, h = 1, dpr = 1, running = false, rafId = 0, staticRaf = 0, lastTs = 0, simTime = 0;
  let hoverTargetX = 0, hoverTargetY = 0, hoverXNorm = 0, hoverYNorm = 0, railGroundX = 0, railGroundY = 0;

  const clouds: CloudActor[] = [
    { sprite: 0, x: 0.74, y: 0.26, scale: 1.85, vx: 0.0105, vy: 0.0024, alpha: 0.38, shAlpha: 0.14, drawX: 0, drawY: 0, drawW: 0, drawH: 0 },
    { sprite: 1, x: -0.28, y: 0.72, scale: 2.15, vx: 0.0086, vy: 0.002, alpha: 0.33, shAlpha: 0.12, drawX: 0, drawY: 0, drawW: 0, drawH: 0 },
    { sprite: 2, x: 1.42, y: 0.48, scale: 1.65, vx: 0.012, vy: 0.0029, alpha: 0.3, shAlpha: 0.11, drawX: 0, drawY: 0, drawW: 0, drawH: 0 },
  ];
  let eagle: EagleActor | null = spawnEagle(10.5);
  let nextEagleTimer = 0;

  const ensureSprites = () => {
    if (sprites) return sprites;
    const onLoad = () => { if (!running && !reducedMotion) renderFrame(0); };
    sprites = [0, 1, 2].map((i) => ({
      cloud: loadSprite(`/media/ubisoft/cloud_${i}.webp`, onLoad),
      shadow: loadSprite(`/media/ubisoft/shadow_${i}.webp`, onLoad),
    }));
    return sprites;
  };

  const scheduleStaticRender = () => {
    if (running || staticRaf || reducedMotion || !sprites) return;
    staticRaf = requestAnimationFrame(() => {
      staticRaf = 0;
      if (!running && !reducedMotion && sprites) renderFrame(0);
    });
  };

  const stopLoop = () => {
    running = false;
    hoverTargetX = 0;
    hoverTargetY = 0;
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    if (staticRaf) { cancelAnimationFrame(staticRaf); staticRaf = 0; }
    lastTs = 0;
  };

  const clearForReducedMotion = () => {
    stopLoop();
    hoverTargetX = hoverTargetY = hoverXNorm = hoverYNorm = railGroundX = railGroundY = 0;
    canvasEl.width = 0;
    canvasEl.height = 0;
    if (imgEl) imgEl.style.transform = '';
  };

  function resize(): void {
    if (reducedMotion) { canvasEl.width = 0; canvasEl.height = 0; return; }
    const nextW = canvasEl.clientWidth, nextH = canvasEl.clientHeight;
    if (!nextW || !nextH) return;
    const nextDpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const pw = Math.round(nextW * nextDpr), ph = Math.round(nextH * nextDpr);
    w = nextW; h = nextH; dpr = nextDpr;
    if (canvasEl.width !== pw || canvasEl.height !== ph) {
      canvasEl.width = pw; canvasEl.height = ph;
      if (!running && sprites) renderFrame(0);
    }
  }

  function renderFrame(dt: number): void {
    if (!ctx || reducedMotion || !sprites || !canvasEl.width || !canvasEl.height) return;
    simTime += dt;
    if (dt > 0) {
      const ease = 1 - Math.exp(-dt * 4.5);
      hoverXNorm += (hoverTargetX - hoverXNorm) * ease;
      hoverYNorm += (hoverTargetY - hoverYNorm) * ease;
    }

    const hgx = -hoverXNorm * w * 0.0085, hgy = -hoverYNorm * h * 0.0085;
    const swayEase = smoothstep(0, 1.2, simTime);
    const swayX = (Math.sin(simTime * 0.34) * 0.0095 + Math.sin(simTime * 0.16 + 1.4) * 0.0035) * w * swayEase;
    const swayY = (Math.cos(simTime * 0.28 + 0.7) * 0.0105 + Math.sin(simTime * 0.13) * 0.0038) * h * swayEase;
    const swayRot = (Math.sin(simTime * 0.22 + 0.5) * 0.24 + Math.cos(simTime * 0.12) * 0.09) * swayEase;
    const swayScale = 1.072 + Math.sin(simTime * 0.2) * 0.006 * swayEase;

    if (imgEl && (swayEase > 0 || hgx !== 0 || hgy !== 0)) {
      imgEl.style.transform = `translate3d(${(swayX + hgx).toFixed(2)}px, ${(swayY + hgy).toFixed(2)}px, 0) rotate(${swayRot.toFixed(3)}deg) scale(${swayScale.toFixed(4)})`;
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const scaleK = clamp(w / 1180, 0.58, 1.15);
    const sunDx = 42 * scaleK, sunDy = 48 * scaleK;

    for (let i = 0; i < clouds.length; i++) {
      const c = clouds[i]!;
      c.x += c.vx * dt; c.y += c.vy * dt;
      if (c.x > 1.48) { c.x = -0.46; c.y = 0.14 + ((i * 0.29 + simTime * 0.03) % 0.68); }
      if (c.y > 1.32) c.y = -0.24;

      const cw = 290 * c.scale * scaleK, ch = 185 * c.scale * scaleK;
      const baseX = c.x * w - cw * 0.5, baseY = c.y * h - ch * 0.5;
      c.drawX = baseX + swayX * 1.18 + hgx * 2.35 + railGroundX * 0.25;
      c.drawY = baseY + swayY * 1.18 + hgy * 2.35 + railGroundY * 0.25;
      c.drawW = cw; c.drawH = ch;

      const pair = sprites[c.sprite];
      if (pair && isReady(pair.shadow)) {
        ctx.globalAlpha = c.shAlpha;
        ctx.drawImage(pair.shadow, baseX + swayX * 1.02 + hgx + railGroundX + sunDx, baseY + swayY * 1.02 + hgy + railGroundY + sunDy, cw, ch);
      }
    }
    ctx.globalAlpha = 1;

    if (!eagle) {
      if ((nextEagleTimer -= dt) <= 0) eagle = spawnEagle();
    } else if (!stepEagle(eagle, dt)) {
      eagle = null; nextEagleTimer = 14 + Math.random() * 8;
    }

    if (eagle) {
      const fade = Math.min(
        smoothstep(-0.06, 0.04, eagle.x), smoothstep(1.06, 0.96, eagle.x),
        smoothstep(-0.06, 0.04, eagle.y), smoothstep(1.06, 0.96, eagle.y),
      );
      drawTopDownEagle(
        ctx,
        eagle.x * w + swayX * 1.12 + hgx * 1.45 + railGroundX * 0.62,
        eagle.y * h + swayY * 1.12 + hgy * 1.45 + railGroundY * 0.62,
        eagle.angle, eagle.span * Math.max(0.76, scaleK), eagle.flap, eagle.bank, fade,
      );
    }

    for (const c of clouds) {
      const pair = sprites[c.sprite];
      if (pair && isReady(pair.cloud)) { ctx.globalAlpha = c.alpha; ctx.drawImage(pair.cloud, c.drawX, c.drawY, c.drawW, c.drawH); }
    }
    ctx.globalAlpha = 1;
  }

  function loop(ts: number): void {
    if (!running) return;
    const dt = lastTs ? Math.min(0.05, (ts - lastTs) / 1000) : 0.016;
    lastTs = ts;
    renderFrame(dt);
    rafId = requestAnimationFrame(loop);
  }

  const plateEl = cardEl.querySelector<HTMLElement>('.plate');
  plateEl?.addEventListener('pointermove', (event) => {
    if (reducedMotion || event.pointerType !== 'mouse' || event.buttons !== 0 || cardEl.dataset.active !== 'true') return;
    const rect = plateEl.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    hoverTargetX = clamp(((event.clientX - rect.left) / rect.width) * 2 - 1, -1, 1);
    hoverTargetY = clamp(((event.clientY - rect.top) / rect.height) * 2 - 1, -1, 1);
  });
  plateEl?.addEventListener('pointerleave', () => { hoverTargetX = 0; hoverTargetY = 0; });

  if (reducedMotion) clearForReducedMotion();
  else {
    scheduleIdle(() => {
      if (!reducedMotion && !sprites) { ensureSprites(); resize(); renderFrame(0); }
    }, 2500, 900);
  }

  return {
    setRunning(next) {
      if (reducedMotion) { stopLoop(); return; }
      if (next === running) return;
      if (next) {
        if (staticRaf) { cancelAnimationFrame(staticRaf); staticRaf = 0; }
        running = true; ensureSprites(); resize(); lastTs = 0; rafId = requestAnimationFrame(loop);
      } else {
        stopLoop();
      }
    },
    resize,
    setRailParallax(px, py, isNearActive) {
      if (reducedMotion) return;
      railGroundX = (px / 100) * (w * 1.24);
      railGroundY = (py / 100) * (h * 1.12);
      if (!running && isNearActive && sprites) scheduleStaticRender();
    },
    setReducedMotion(next) {
      reducedMotion = next;
      if (reducedMotion) { clearForReducedMotion(); return; }
      ensureSprites(); resize();
    },
  };
}
