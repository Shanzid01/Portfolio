import { scheduleIdle } from '../lib/dom';
import type { AtmosphereRunner } from './aerial-atmosphere';

const FONT = '"IBM Plex Mono", ui-monospace, monospace';
const SPIN = (Math.PI * 2) / 12;
const HEX_A = 0.5;
const HEX_R = HEX_A / 0.8660254037844386;

function sdHex(px: number, py: number): number {
  let x = Math.abs(py), y = Math.abs(px);
  const k = 2 * Math.min(-0.8660254037844386 * x + 0.5 * y, 0);
  x += k * 0.8660254037844386;
  y -= k * 0.5;
  x -= Math.max(-0.5773502691896257 * HEX_A, Math.min(0.5773502691896257 * HEX_A, x));
  y -= HEX_A;
  return Math.sqrt(x * x + y * y) * Math.sign(y);
}

function sdPolygonLocal(x: number, y: number, z: number): number {
  const r1 = Math.abs(sdHex(x + HEX_A, y - HEX_R * 0.5)) - 0.112;
  const r2 = Math.abs(sdHex(x - HEX_A, y + HEX_R * 0.5)) - 0.112;
  const n1 = Math.max(Math.abs(x + 0.16) - 0.15, Math.abs(y + 0.11) - 0.18);
  const n2 = Math.max(Math.abs(x - 0.16) - 0.15, Math.abs(y - 0.11) - 0.18);
  const d2 = Math.min(Math.max(r1, -n1), Math.max(r2, -n2));
  const wz = Math.abs(z) - 0.084;
  const ox = Math.max(d2, 0), oy = Math.max(wz, 0);
  return Math.min(Math.max(d2, wz), 0) + Math.sqrt(ox * ox + oy * oy) - 0.022;
}

function tracePolygon(
  nx: number,
  ny: number,
  cy: number,
  sy: number,
  cp: number,
  sp: number,
  rox: number,
  roy: number,
  roz: number,
): number {
  const rl = Math.sqrt(nx * nx + ny * ny + 5.5225);
  const rdx = nx / rl, rdy = ny / rl, rdz = 2.35 / rl;
  const dx = rdx * cy - rdz * sy;
  const dz1 = rdx * sy + rdz * cy;
  const dy = rdy * cp - dz1 * sp;
  const dz = rdy * sp + dz1 * cp;

  const invX = 1 / (dx || 1e-9), invY = 1 / (dy || 1e-9), invZ = 1 / (dz || 1e-9);
  const tx0 = (-1.18 - rox) * invX, tx1 = (1.18 - rox) * invX;
  const ty0 = (-1.02 - roy) * invY, ty1 = (1.02 - roy) * invY;
  const tz0 = (-0.14 - roz) * invZ, tz1 = (0.14 - roz) * invZ;
  const tMin = Math.max(Math.min(tx0, tx1), Math.min(ty0, ty1), Math.min(tz0, tz1), 0.1);
  const tMax = Math.min(Math.max(tx0, tx1), Math.max(ty0, ty1), Math.max(tz0, tz1));
  if (tMin > tMax) return -1;

  for (let i = 0, t = tMin; i < 20 && t <= tMax; i++) {
    const px = rox + dx * t, py = roy + dy * t, pz = roz + dz * t;
    const d = sdPolygonLocal(px, py, pz);
    if (d < 0.004) {
      const e = 0.0035;
      const gx = sdPolygonLocal(px + e, py, pz) - d;
      const gy = sdPolygonLocal(px, py + e, pz) - d;
      const gz = sdPolygonLocal(px, py, pz + e) - d;
      const nl = Math.sqrt(gx * gx + gy * gy + gz * gz) || 1;
      const lx = gx / nl, ly = gy / nl, lz = gz / nl;
      const wy = ly * cp + lz * sp;
      const wz1 = -ly * sp + lz * cp;
      const wx = lx * cy + wz1 * sy;
      const wz = -lx * sy + wz1 * cy;
      const bevel = Math.max(0, Math.min(1, (0.93 - Math.abs(lz)) / 0.24));
      const vGrad = Math.max(0, Math.min(1, (py + 0.95) * 0.48));
      const flat = 0.18 + vGrad * 0.26 + Math.max(0, -wz) * 0.16;
      const diff = Math.max(0, wx * 0.56 + wy * 0.74 - wz * 0.37);
      const s = Math.max(0, wx * 0.34 + wy * 0.54 - wz * 0.77);
      const s2 = s * s;
      const edge = 0.24 + diff * 0.52 + s2 * s2 * s * 0.34 + vGrad * 0.14;
      return Math.max(0, Math.min(1, flat * (1 - bevel) + edge * bevel));
    }
    t += d;
  }
  return -1;
}

const noise = (a: number, b: number) => (((Math.imul(a, 374761393) + Math.imul(b, 668265263)) ^ (a * 1274126177)) >>> 16) / 65536;

export function createNiftymintsScene(
  canvasEl: HTMLCanvasElement,
  initialReduced: boolean,
): AtmosphereRunner | null {
  const ctx = canvasEl.getContext('2d');
  if (!ctx) return null;

  const isLowPower = document.documentElement.classList.contains('low-power');
  let reduced = initialReduced, w = 0, h = 0, dpr = 1;
  let running = false, ready = false, drawn = false, rafId = 0, lastTs = 0, simTime = 0;

  const stop = () => {
    running = false;
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    lastTs = 0;
  };

  function render(): void {
    if (!ctx || !w || !h || !canvasEl.width || !canvasEl.height) return;
    drawn = true;
    const t = reduced ? 0 : simTime;

    const isCompact = w < 760;
    const cw = Math.min(w / (w >= 1140 ? 156 : isCompact ? 64 : 118), h / (26 * 1.635));
    const ch = cw * 1.635;
    const cols = Math.max(44, Math.floor(w / cw + 1e-6));
    const rows = Math.max(26, Math.floor(h / ch + 1e-6));

    const fH = h * (isCompact ? 0.54 : 0.68);
    const fW = Math.min(w * (isCompact ? 0.4 : 0.29), fH * 0.84);
    const halfC = Math.max(11, Math.min(Math.floor((cols - 10) * 0.5), Math.round((fW / cw) * 0.5)));
    const halfR = Math.max(7, Math.min(Math.floor((rows - 6) * 0.5), Math.round((fH / ch) * 0.5)));
    const fC0 = Math.max(3, Math.floor(cols * 0.5) - halfC);
    const fC1 = Math.min(cols - 5, Math.floor(cols * 0.5) + halfC);
    const fR0 = Math.max(2, Math.floor(rows * 0.5) - halfR);
    const fR1 = Math.min(rows - 4, Math.floor(rows * 0.5) + halfR);
    const ox = (w - (fC0 + fC1 + 1) * cw) * 0.5;
    const oy = (h - (fR0 + fR1 + 1) * ch) * 0.5;
    const sepRow = fR1 - 3;
    const polyScale = Math.max(18, Math.min((fC1 - fC0 - 3) * cw, (fR1 - fR0 - 5) * ch) * 0.41);

    const leftX = Math.round(ox + (fC0 + 0.5) * cw);
    const rightX = Math.round(ox + (fC1 + 0.5) * cw);
    const topY = Math.round(oy + (fR0 + 0.5) * ch);
    const sepY = Math.round(oy + (sepRow + 0.5) * ch);
    const botY = Math.round(oy + (fR1 + 0.5) * ch);
    const fontSize = ch * 1.01;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `400 ${fontSize.toFixed(2)}px ${FONT}`;

    const shX = Math.round(rightX + cw * 1.15);
    const shY = Math.round(botY + ch * 0.72);
    const shTop = Math.round(topY + ch * 0.72);
    const shLeft = Math.round(leftX + cw * 1.15);

    const bleedX = w * (12 / 124);
    const fadeW = Math.max(cw * 5, (leftX - bleedX) * 0.42);
    const cardMidY = (topY + botY) * 0.5;
    const halfSpanY = (botY - topY) * 0.5;
    const laneCount = isCompact ? 11 : 17;
    const laneGap = (botY - topY - ch * 1.6) / (laneCount - 1);
    const outHalf = Math.min(halfSpanY * 0.72, polyScale * 1.02);
    const outTop = cardMidY - outHalf;
    const outCount = isCompact ? 9 : 11;
    const outGap = (outHalf * 2) / (outCount - 1);
    const funnelStartHalf = Math.max(halfSpanY * 1.25, h * 0.44);
    const speedScale = Math.min(1, Math.max(0.52, (leftX - bleedX) / 420));

    const drawPhotoStream = (isRight: boolean) => {
      const clipL = isRight ? shX + cw * 1.1 : 0;
      const clipR = isRight ? w : leftX - cw * 1.1;
      if (clipR <= clipL) return;
      ctx.save();
      ctx.beginPath();
      if (isRight) ctx.rect(clipL, outTop - ch, clipR - clipL, outHalf * 2 + ch * 2);
      else ctx.rect(clipL, 0, clipR - clipL, h);
      ctx.clip();

      ctx.strokeStyle = isRight ? '#C49EFF' : '#9894AE';
      ctx.lineWidth = 1;

      const count = isRight ? outCount : laneCount;
      for (let lane = 0; lane < count; lane++) {
        const tier = lane % 3;
        const laneNorm = (lane / (count - 1)) * 2 - 1;
        const yEnv = Math.max(0.24, 1 - Math.pow(Math.abs(laneNorm), 1.8) * (isRight ? 0.72 : 0.48)) * (tier === 0 ? 1 : tier === 1 ? 0.76 : 0.5);
        const scale = (isCompact ? 0.85 : 1) * (tier === 0 ? 1 : tier === 1 ? 0.82 : 0.66);
        const baseW = Math.max(5, Math.round(cw * 0.92 * scale));
        const baseH = Math.max(6, Math.round(baseW * 1.18));
        const speed = ((isRight ? 46 : 28 + noise(lane, 19) * 14) - tier * 5) * cw * speedScale;
        const period = ((isRight ? 4.4 : 4.2 + noise(lane, 7) * 2.4) + tier * 1.1) * cw;
        const phase = (isRight ? (lane * 3.7 + 1.9) * cw : noise(lane, 31) * period * 3) % period;
        const k0 = Math.floor((clipL - baseW * 2 - t * speed - phase) / period);
        const k1 = Math.ceil((clipR + baseW * 2 - t * speed - phase) / period);
        const rowY = isRight ? Math.round(outTop + lane * outGap) : 0;

        for (let k = k0; k <= k1; k++) {
          let x = Math.round(k * period + t * speed + phase);
          let y = rowY;
          let pw = baseW;
          let ph = baseH;
          if (!isRight) {
            const h0 = noise(k + 503, lane * 17 + 3);
            if (h0 < 0.16) continue;
            const h1 = noise(k + 131, lane * 29 + 11);
            const h2 = noise(k + 277, lane * 43 + 7);
            x += Math.round((h1 - 0.5) * period * 0.65);
            const p = Math.max(0, Math.min(1, (x - bleedX) / Math.max(1, clipR - bleedX)));
            const s = p * p * (3 - 2 * p);
            const spread = funnelStartHalf + (outHalf - funnelStartHalf) * s;
            y = Math.round(cardMidY + laneNorm * spread + (h2 - 0.5) * laneGap * (1.5 - 0.7 * s));
            const aspect = h0 < 0.45 ? 1.45 : h0 < 0.72 ? 0.74 : 1.05;
            pw = Math.max(4, Math.round(baseW * (0.75 + h1 * 0.55) * (aspect > 1 ? 1.12 : 0.92)));
            ph = Math.max(4, Math.round(pw / aspect));
          }
          if (x + pw + 1 < clipL || x > clipR) continue;
          const edgeDist = isRight ? (w - bleedX) - x : x - bleedX;
          const env = Math.max(0.08, Math.min(1, edgeDist / fadeW)) * yEnv;
          const ty = Math.round(y - ph * 0.5);

          if (isRight) {
            ctx.fillStyle = '#8FB4FF';
            ctx.globalAlpha = 0.3 * env;
            ctx.fillRect(x + 1, ty + 1, pw, ph);
          }

          ctx.fillStyle = isRight ? '#150F28' : '#110E1B';
          ctx.globalAlpha = 0.88 * env;
          ctx.fillRect(x, ty, pw, ph);

          ctx.fillStyle = isRight ? '#B284FF' : '#9490AB';
          ctx.globalAlpha = (isRight ? 0.34 : 0.2) * env;
          ctx.fillRect(x + 1, ty + 1, Math.max(1, pw - 2), Math.max(1, ph - (isRight ? 3 : 2)));

          ctx.globalAlpha = (isRight ? 0.72 : 0.4) * env;
          ctx.strokeRect(x + 0.5, ty + 0.5, pw - 1, ph - 1);
        }
      }
      ctx.restore();
    };

    drawPhotoStream(false);
    drawPhotoStream(true);

    const padX = Math.max(2, Math.round(cw * 0.28));
    const padY = Math.max(2, Math.round(ch * 0.22));

    ctx.globalAlpha = 1;
    ctx.fillStyle = 'rgba(136, 174, 255, 0.14)';
    ctx.fillRect(rightX + padX, shTop, shX - rightX - padX, shY - shTop);
    ctx.fillRect(shLeft, botY + padY, rightX + padX - shLeft, shY - botY - padY);

    ctx.fillStyle = '#8FB4FF';
    ctx.globalAlpha = 0.28;
    for (let col = fC0 + 2; col <= fC1; col++) {
      ctx.fillText('-', Math.round(ox + (col + 0.5) * cw), shY);
    }
    for (let y = shTop + ch; y < shY - ch * 0.45; y += ch) {
      ctx.fillText('|', shX, Math.round(y));
    }
    ctx.globalAlpha = 0.42;
    ctx.fillText('+', shX, shY);
    ctx.fillText('+', shX, shTop);
    ctx.fillText('+', shLeft, shY);

    ctx.fillStyle = '#DACEFF';
    ctx.globalAlpha = 0.24;
    for (let col = fC0 + 1; col < fC1; col++) {
      const x = Math.round(ox + (col + 0.5) * cw);
      ctx.fillText('-', x, topY);
      ctx.fillText('-', x, botY);
    }
    for (let r = fR0 + 1; r < fR1; r++) {
      if (r === sepRow) continue;
      const y = Math.round(oy + (r + 0.5) * ch);
      ctx.fillText('|', leftX, y);
      ctx.fillText('|', rightX, y);
    }
    ctx.globalAlpha = 0.14;
    for (let col = fC0 + 1; col < fC1; col++) {
      ctx.fillText('-', Math.round(ox + (col + 0.5) * cw), sepY);
    }
    ctx.globalAlpha = 0.38;
    ctx.fillText('+', leftX, topY); ctx.fillText('+', rightX, topY);
    ctx.fillText('+', leftX, botY); ctx.fillText('+', rightX, botY);
    ctx.globalAlpha = 0.24;
    ctx.fillText('+', leftX, sepY); ctx.fillText('+', rightX, sepY);

    const footerY = Math.round(oy + (fR1 - 1) * ch);
    ctx.font = `400 ${(fontSize * 0.82).toFixed(2)}px ${FONT}`;
    ctx.textAlign = 'left'; ctx.globalAlpha = 0.56; ctx.fillStyle = '#CFC7E6';
    ctx.fillText('#niftymints', Math.round(leftX + cw * 1.5), footerY);
    ctx.font = `400 ${(fontSize * 0.7).toFixed(2)}px ${FONT}`;
    ctx.textAlign = 'right'; ctx.globalAlpha = 0.36; ctx.fillStyle = '#A49BC0';
    ctx.fillText('ERC-721', Math.round(rightX - cw * 1.5), footerY);
    ctx.textAlign = 'center';

    const yaw = 0.3 + t * SPIN, pitch = 0.06 + Math.sin(t * SPIN) * 0.04;
    const cyaw = Math.cos(yaw), syaw = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
    const rox = 3.2 * syaw;
    const roz1 = -3.2 * cyaw;
    const roy = -roz1 * sp;
    const roz = roz1 * cp;

    const eScale = isCompact ? 0.36 : 0.44;
    const eCw = cw * eScale, eCh = ch * eScale;
    const eCx = (leftX + rightX) * 0.5, eCy = (topY + sepY) * 0.5;
    const halfCols = Math.floor((rightX - leftX - cw * 2.6) / (2 * eCw));
    const halfRows = Math.floor((sepY - topY - ch * 1.4) / (2 * eCh));

    ctx.font = `400 ${(fontSize * eScale).toFixed(2)}px ${FONT}`;
    ctx.globalAlpha = 1;
    for (let er = -halfRows; er <= halfRows; er++) {
      const yMid = eCy + er * eCh;
      const ny = (eCy - yMid) / polyScale;
      if (ny * ny > 1.15) continue;
      for (let ec = -halfCols; ec <= halfCols; ec++) {
        const xMid = eCx + ec * eCw;
        const nx = (xMid - eCx) / polyScale;
        if (nx * nx + ny * ny > 1.15) continue;
        const lit = tracePolygon(nx, ny, cyaw, syaw, cp, sp, rox, roy, roz);
        if (lit < 0) continue;
        const hc = noise(ec + 128, er + 128);
        const lv = lit + (hc - 0.5) * 0.055;
        ctx.fillStyle =
          lv > 0.74 ? '#DCD2FF' :
          lv > 0.58 ? '#B69FF5' :
          lv > 0.44 ? '#8E6EE0' :
          lv > 0.30 ? '#6C4AC4' :
          lv > 0.18 ? '#4F3498' : '#382570';
        const chOut =
          lv > 0.74 ? (hc > 0.4 ? '+' : '0') :
          lv > 0.58 ? (hc > 0.35 ? '0' : 'G') :
          lv > 0.44 ? (hc > 0.3 ? 'G' : '0') :
          lv > 0.30 ? (hc > 0.35 ? 'n' : 'G') :
          lv > 0.18 ? (hc > 0.4 ? 'n' : 'Y') : (hc > 0.65 ? '_' : 'n');
        ctx.fillText(chOut, Math.round(xMid), Math.round(yMid));
      }
    }
  }

  function resize(): void {
    if (!ready) return;
    const nextW = canvasEl.clientWidth, nextH = canvasEl.clientHeight;
    if (!nextW || !nextH) return;
    w = nextW; h = nextH;
    dpr = Math.min(window.devicePixelRatio || 1, isLowPower ? 1 : w < 640 ? 3 : 2);
    const pw = Math.round(w * dpr), ph = Math.round(h * dpr);
    const reset = canvasEl.width !== pw || canvasEl.height !== ph;
    if (reset) { canvasEl.width = pw; canvasEl.height = ph; }
    if (reset || !drawn) render();
  }

  function loop(ts: number): void {
    if (!running) return;
    const dt = lastTs ? Math.min(0.05, (ts - lastTs) / 1000) : 0.016;
    lastTs = ts;
    if (!reduced) simTime += dt;
    render();
    rafId = requestAnimationFrame(loop);
  }

  document.fonts?.ready.then(() => { if (drawn && !running) render(); }, () => {});
  scheduleIdle(() => { if (!ready) { ready = true; resize(); } }, 1500, 300);

  return {
    setRunning(next) {
      if (reduced) {
        stop();
        if (next && !drawn) { ready = true; resize(); }
        return;
      }
      if (next === running) return;
      if (next) { ready = true; running = true; resize(); lastTs = 0; rafId = requestAnimationFrame(loop); }
      else stop();
    },
    resize,
    setReducedMotion(next) {
      reduced = next;
      if (reduced) stop();
      if (drawn) render();
    },
  };
}
