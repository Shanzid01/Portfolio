import { clamp } from '../lib/carousel';
import {
  computeCloneColumnCount,
  packCollageColumns,
  wrapTrackPos,
  type CollageColumn,
  type LatelyItem,
} from '../lib/collage';
import { isArrowControlFocused } from '../lib/dom';
import { isConstrainedNetwork, type MotionController } from '../lib/motion';

const DRIFT_PX_PER_SEC = 24;

interface DragSample { startX: number; startY: number; startPos: number; lastX: number; lastT: number; vel: number; }

const startSample = (x: number, y: number, pos: number): DragSample =>
  ({ startX: x, startY: y, startPos: pos, lastX: x, lastT: performance.now(), vel: 0 });

function updateSample(s: DragSample, x: number): void {
  const now = performance.now(), dt = now - s.lastT;
  if (dt >= 4) {
    s.vel = 0.65 * clamp(((s.lastX - x) / dt) * 1000, -3600, 3600) + 0.35 * s.vel;
    s.lastX = x; s.lastT = now;
  }
}

function parseLatelyPayload(payload: unknown): LatelyItem[] {
  const raw = payload && typeof payload === 'object' ? (payload as { items?: unknown }).items : null;
  if (!Array.isArray(raw)) return [];
  const valid: LatelyItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Partial<LatelyItem>;
    if (typeof item.id !== 'string' || typeof item.src !== 'string') continue;
    const videoSrc = typeof item.videoSrc === 'string' && item.videoSrc.length > 0 ? item.videoSrc : undefined;
    valid.push({
      id: item.id, src: item.src,
      ...(videoSrc ? { videoSrc } : {}),
      w: typeof item.w === 'number' && item.w > 0 ? item.w : 1200,
      h: typeof item.h === 'number' && item.h > 0 ? item.h : 1600,
      isoDate: typeof item.isoDate === 'string' ? item.isoDate : '',
      date: typeof item.date === 'string' ? item.date : '',
      ts: typeof item.ts === 'number' ? item.ts : 0,
      alt: typeof item.alt === 'string' ? item.alt : '',
    });
  }
  return valid;
}

function createPhotoTile(item: LatelyItem, idx: number, extraClass?: string): HTMLElement {
  const figure = document.createElement('figure');
  figure.className = extraClass ? `photo-tile ${extraClass}` : 'photo-tile';
  figure.style.setProperty('--c-delay', `${Math.min(idx, 8) * 40}ms`);
  const img = document.createElement('img');
  img.src = item.src;
  img.alt = item.videoSrc ? '' : (item.alt || `Personal photo taken ${item.date}`);
  if (item.videoSrc) img.setAttribute('aria-hidden', 'true');
  img.loading = 'lazy'; img.decoding = 'async'; img.draggable = false;
  figure.append(img);

  if (item.videoSrc) {
    const video = document.createElement('video');
    video.src = item.videoSrc;
    video.muted = true;
    video.loop = true;
    video.playsInline = true;
    video.preload = 'none';
    video.setAttribute('muted', '');
    video.setAttribute('playsinline', '');
    video.setAttribute('aria-label', item.alt || `Clip from ${item.date}`);
    video.addEventListener(
      'playing',
      () => {
        if (typeof video.requestVideoFrameCallback === 'function') {
          video.requestVideoFrameCallback(() => video.classList.add('is-ready'));
        } else {
          requestAnimationFrame(() => video.classList.add('is-ready'));
        }
      },
      { once: true },
    );
    figure.append(video);
  }

  const caption = document.createElement('figcaption');
  caption.className = 'photo-date';
  caption.textContent = item.date;
  figure.append(caption);
  return figure;
}

function buildColumnEl(col: CollageColumn, counter: { value: number }): HTMLDivElement {
  const el = document.createElement('div');
  el.className = `collage-col ${col.kind}`;
  if (col.wide) el.append(createPhotoTile(col.wide, counter.value++, 'tile-wide'));
  for (const item of col.items) el.append(createPhotoTile(item, counter.value++));
  return el;
}

function populateCloneSet(container: HTMLElement, cols: readonly CollageColumn[], count: number, fromEnd: boolean): void {
  const frag = document.createDocumentFragment();
  const len = cols.length;
  if (len && count > 0) {
    if (fromEnd) {
      for (let k = count - 1; k >= 0; k--) frag.append(buildColumnEl(cols[((len - 1 - (k % len)) + len) % len]!, { value: k }));
    } else {
      for (let k = 0; k < count; k++) frag.append(buildColumnEl(cols[k % len]!, { value: k }));
    }
  }
  container.replaceChildren(frag);
}

export function mountLatelyCollage(motion: MotionController): void {
  const section = document.getElementById('latelySection');
  const scroller = document.getElementById('collageScroller');
  const track = document.getElementById('collageTrack');
  const heading = document.getElementById('latelyHeading');
  if (!section || !scroller || !track) return;

  const hideScroller = () => { scroller.hidden = true; section.classList.add('is-empty'); };

  function setupCollage(columns: readonly CollageColumn[]): void {
    scroller!.hidden = false;
    section!.classList.remove('is-empty');

    let isVisible = false, isKeyboardInView = false, isHovered = false;
    let mouseDrag: DragSample | null = null;
    let touchDrag: DragSample | null = null;
    let touchLock: 'x' | 'y' | null = null;
    let hoveredTile: HTMLElement | null = null;
    let activeDateTile: HTMLElement | null = null;
    let lastTilePointerType = 'mouse';
    let manualPauseUntil = 0, trackPos = 0, minOffset = 0, stride = 0, autoDriftSpeed = 0, manualVel = 0;
    let driftLastNow = 0, driftRaf = 0, leadCount = -1, trailCount = -1;

    const visibleVideos = new Set<HTMLVideoElement>();
    const canPlayVideos = () => isVisible && !document.hidden && !motion.isReduced() && !isConstrainedNetwork();

    const startVideo = (video: HTMLVideoElement) => {
      if (video.preload === 'none') video.preload = 'metadata';
      if (video.paused) video.play().catch(() => {});
    };

    const videoIO = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const video = entry.target as HTMLVideoElement;
          if (!video.isConnected) {
            visibleVideos.delete(video);
            videoIO.unobserve(video);
            continue;
          }
          if (entry.isIntersecting) {
            visibleVideos.add(video);
            if (canPlayVideos()) startVideo(video);
          } else {
            visibleVideos.delete(video);
            if (!video.paused) video.pause();
          }
        }
      },
      { root: scroller!, rootMargin: '0px 180px 0px 180px', threshold: 0.01 },
    );

    const releaseVideosIn = (container: HTMLElement) => {
      for (const video of container.querySelectorAll<HTMLVideoElement>('video')) {
        if (!video.paused) video.pause();
        visibleVideos.delete(video);
        videoIO.unobserve(video);
      }
    };

    const observeVideosIn = (container: HTMLElement) => {
      for (const video of container.querySelectorAll<HTMLVideoElement>('video')) videoIO.observe(video);
    };

    const syncVideos = () => {
      if (canPlayVideos()) {
        for (const video of visibleVideos) {
          if (video.isConnected) startVideo(video);
          else visibleVideos.delete(video);
        }
      } else {
        for (const video of track!.querySelectorAll<HTMLVideoElement>('video')) {
          if (!video.paused) video.pause();
        }
      }
    };

    const wakeLoop = () => {
      if (!isVisible || document.hidden || driftRaf) return;
      driftLastNow = 0;
      driftRaf = requestAnimationFrame(collageFrame);
    };

    const clearHover = () => { if (hoveredTile) { hoveredTile.classList.remove('is-hovered'); hoveredTile = null; } };

    const setActiveDateTile = (tile: HTMLElement | null) => {
      if (activeDateTile && activeDateTile !== tile) activeDateTile.classList.remove('is-date-shown');
      activeDateTile = tile && tile.isConnected ? tile : null;
      if (activeDateTile) activeDateTile.classList.add('is-date-shown');
      else wakeLoop();
    };

    const applyTransform = () => { track!.style.transform = `translate3d(${(-trackPos).toFixed(3)}px, 0, 0)`; };

    const makeSet = (hidden: boolean) => {
      const el = document.createElement('div');
      el.className = 'collage-set';
      if (hidden) el.setAttribute('aria-hidden', 'true');
      return el;
    };

    const leadSet = makeSet(true), primarySet = makeSet(false), trailSet = makeSet(true);
    const counter = { value: 0 };
    for (const col of columns) primarySet.append(buildColumnEl(col, counter));
    track!.replaceChildren(leadSet, primarySet, trailSet);
    observeVideosIn(primarySet);

    function syncGeometry(preservePosition: boolean): void {
      if (activeDateTile && !activeDateTile.isConnected) setActiveDateTile(null);
      const rel = preservePosition && stride > 0 ? trackPos - minOffset : 0;
      const spineLeft = heading ? Math.max(0, heading.getBoundingClientRect().left) : 0;
      const h = primarySet.offsetHeight || 560;
      const neededLead = computeCloneColumnCount(columns, Math.max(spineLeft, 320) + 320, h, true);
      const neededTrail = computeCloneColumnCount(columns, Math.max(scroller!.clientWidth, 1600) + 320, h, false);

      if (neededLead !== leadCount) {
        clearHover(); setActiveDateTile(null); releaseVideosIn(leadSet); leadCount = neededLead;
        populateCloneSet(leadSet, columns, leadCount, true);
        observeVideosIn(leadSet);
      }
      if (neededTrail !== trailCount) {
        clearHover(); setActiveDateTile(null); releaseVideosIn(trailSet); trailCount = neededTrail;
        populateCloneSet(trailSet, columns, trailCount, false);
        observeVideosIn(trailSet);
      }

      const primaryLeft = primarySet.offsetLeft;
      stride = Math.max(0, trailSet.offsetLeft - primaryLeft);
      minOffset = Math.max(0, primaryLeft - spineLeft);
      trackPos = preservePosition ? wrapTrackPos(minOffset + rel, stride, minOffset) : minOffset;
      applyTransform();
    }

    function collageFrame(now: number): void {
      driftRaf = 0;
      if (!isVisible || document.hidden) { driftLastNow = 0; return; }
      if (activeDateTile && !activeDateTile.isConnected) activeDateTile = null;
      if (!driftLastNow) driftLastNow = now;
      const dt = Math.min((now - driftLastNow) / 1000, 0.05);
      driftLastNow = now;

      let keepLoop = false;
      let moved = false;
      if (!mouseDrag && touchLock !== 'x') {
        if (Math.abs(manualVel) > 4) {
          trackPos = wrapTrackPos(trackPos + manualVel * dt, stride, minOffset);
          manualVel *= Math.pow(0.055, dt);
          if (Math.abs(manualVel) <= 4) manualVel = 0;
          moved = true;
          keepLoop = true;
        } else if (!motion.isReduced()) {
          const held = isHovered || Boolean(activeDateTile);
          const paused = held || now < manualPauseUntil;
          autoDriftSpeed += ((paused ? 0 : DRIFT_PX_PER_SEC) - autoDriftSpeed) * (1 - Math.pow(paused ? 0.0008 : 0.04, dt));
          if (autoDriftSpeed > 0.05) {
            trackPos = wrapTrackPos(trackPos + autoDriftSpeed * dt, stride, minOffset);
            moved = true;
            keepLoop = true;
          } else {
            autoDriftSpeed = 0;
          }
          if (!held) keepLoop = true;
        } else {
          autoDriftSpeed = 0;
        }
        if (moved) applyTransform();
      }
      if (keepLoop) driftRaf = requestAnimationFrame(collageFrame);
      else driftLastNow = 0;
    }

    function syncLoop(): void {
      syncVideos();
      if (isVisible && !document.hidden && (!motion.isReduced() || Math.abs(manualVel) > 4)) { wakeLoop(); return; }
      if (driftRaf) { cancelAnimationFrame(driftRaf); driftRaf = 0; driftLastNow = 0; autoDriftSpeed = 0; }
    }

    function commitRelease(s: DragSample, pauseMs: number): void {
      const stale = performance.now() - s.lastT > 90;
      manualVel = !stale && !motion.isReduced() && Math.abs(s.vel) > 60 ? s.vel : 0;
      autoDriftSpeed = 0;
      manualPauseUntil = performance.now() + pauseMs;
      wakeLoop();
    }

    const tileAt = (target: EventTarget | null) => target instanceof Element ? target.closest<HTMLElement>('.photo-tile') : null;

    track!.addEventListener('pointerover', (e) => {
      if (e.pointerType !== 'mouse' || mouseDrag || touchLock === 'x' || Math.abs(manualVel) > 40) return;
      const tile = tileAt(e.target);
      if (!tile || tile === hoveredTile) return;
      clearHover(); hoveredTile = tile; hoveredTile.classList.add('is-hovered');
    });
    track!.addEventListener('pointerout', (e) => {
      if (e.pointerType === 'mouse' && hoveredTile && tileAt(e.relatedTarget) !== hoveredTile) clearHover();
    });
    track!.addEventListener('pointerdown', (e) => { if (tileAt(e.target)) lastTilePointerType = e.pointerType || 'mouse'; });
    track!.addEventListener('click', (e) => {
      if (lastTilePointerType === 'mouse') return;
      const tile = tileAt(e.target);
      if (tile) setActiveDateTile(activeDateTile === tile ? null : tile);
    });
    document.addEventListener('pointerdown', (e) => { if (activeDateTile && !tileAt(e.target)) setActiveDateTile(null); });

    scroller!.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') isHovered = true; });
    scroller!.addEventListener('pointerleave', () => { isHovered = false; clearHover(); wakeLoop(); });

    function endMouseDrag(event?: Event): void {
      if (!mouseDrag) return;
      if (event instanceof PointerEvent && event.pointerType && event.pointerType !== 'mouse') return;
      const s = mouseDrag; mouseDrag = null;
      scroller!.classList.remove('is-dragging');
      if (event instanceof PointerEvent && scroller!.hasPointerCapture(event.pointerId)) {
        try { scroller!.releasePointerCapture(event.pointerId); } catch {}
      }
      commitRelease(s, 1200);
    }

    scroller!.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'mouse' || e.button !== 0) return;
      mouseDrag = startSample(e.clientX, e.clientY, trackPos);
      clearHover(); manualVel = 0; autoDriftSpeed = 0;
      scroller!.classList.add('is-dragging');
      try { scroller!.setPointerCapture(e.pointerId); } catch {}
    });

    window.addEventListener('pointermove', (e) => {
      if (!mouseDrag || e.pointerType !== 'mouse') return;
      if (e.buttons === 0) { endMouseDrag(e); return; }
      trackPos = wrapTrackPos(mouseDrag.startPos - (e.clientX - mouseDrag.startX), stride, minOffset);
      applyTransform();
      updateSample(mouseDrag, e.clientX);
    });

    scroller!.addEventListener('lostpointercapture', endMouseDrag);
    for (const evt of ['pointerup', 'pointercancel', 'blur'] as const) window.addEventListener(evt, endMouseDrag);

    function endTouch(): void {
      if (touchDrag && touchLock === 'x') commitRelease(touchDrag, 1400);
      touchDrag = null; touchLock = null;
    }

    scroller!.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) { endTouch(); return; }
      const t = e.touches[0]!;
      touchDrag = startSample(t.clientX, t.clientY, trackPos);
      touchLock = null;
    }, { passive: true });

    scroller!.addEventListener('touchmove', (e) => {
      if (!touchDrag || e.touches.length !== 1) { endTouch(); return; }
      const t = e.touches[0]!;
      const dx = t.clientX - touchDrag.startX, dy = t.clientY - touchDrag.startY;
      if (touchLock === null) {
        if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
        touchLock = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
        if (touchLock === 'x') { manualVel = 0; autoDriftSpeed = 0; setActiveDateTile(null); }
      }
      if (touchLock !== 'x') return;
      e.preventDefault();
      trackPos = wrapTrackPos(touchDrag.startPos - dx, stride, minOffset);
      applyTransform();
      updateSample(touchDrag, t.clientX);
    }, { passive: false });

    scroller!.addEventListener('touchend', endTouch, { passive: true });
    scroller!.addEventListener('touchcancel', endTouch, { passive: true });

    scroller!.addEventListener('wheel', (e) => {
      const rawDx = e.deltaMode === 1 ? e.deltaX * 40 : e.deltaX;
      const rawDy = e.deltaMode === 1 ? e.deltaY * 40 : e.deltaY;
      const dx = Math.abs(rawDx) > Math.abs(rawDy) ? rawDx : e.shiftKey ? rawDy : 0;
      if (!dx) return;
      e.preventDefault();
      clearHover(); manualVel = 0; autoDriftSpeed = 0; manualPauseUntil = performance.now() + 1200;
      trackPos = wrapTrackPos(trackPos + dx, stride, minOffset);
      applyTransform();
      wakeLoop();
    }, { passive: false });

    document.addEventListener('keydown', (e) => {
      if (!isKeyboardInView || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if ((e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') || isArrowControlFocused()) return;
      e.preventDefault();
      const dir = e.key === 'ArrowRight' ? 1 : -1;
      if (motion.isReduced()) { trackPos = wrapTrackPos(trackPos + dir * 240, stride, minOffset); applyTransform(); return; }
      manualVel = dir * 900; autoDriftSpeed = 0; manualPauseUntil = performance.now() + 1200;
      wakeLoop();
    });

    let hasMeasured = false, lastSW = 0, lastPW = 0, lastPH = 0;
    const handleResize = () => {
      const sw = scroller!.clientWidth, pw = primarySet.offsetWidth, ph = primarySet.offsetHeight;
      if (!sw || !ph) return;
      if (hasMeasured && sw === lastSW && pw === lastPW && ph === lastPH) return;
      const preserve = hasMeasured;
      hasMeasured = true; lastSW = sw; lastPW = pw; lastPH = ph;
      syncGeometry(preserve);
    };

    const ro = new ResizeObserver(handleResize);
    ro.observe(scroller!);
    ro.observe(primarySet);
    new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        isVisible = entry.isIntersecting;
        isKeyboardInView = entry.intersectionRatio >= 0.5;
        syncLoop();
      },
      { threshold: [0.05, 0.5], rootMargin: '120px 0px' },
    ).observe(scroller!);
    document.addEventListener('visibilitychange', syncLoop);
    motion.subscribe(() => { autoDriftSpeed = 0; syncLoop(); });

    requestAnimationFrame(() => {
      handleResize();
      if (motion.isReduced()) section!.classList.add('collage-ready');
      else requestAnimationFrame(() => section!.classList.add('collage-ready'));
    });
  }

  hideScroller();

  const bootIO = new IntersectionObserver(
    (entries) => {
      if (!entries[0]?.isIntersecting) return;
      bootIO.disconnect();
      fetch('/api/lately')
        .then((r) => (r.ok ? r.json() : null))
        .then((payload) => {
          const items = parseLatelyPayload(payload);
          const cols = items.length ? packCollageColumns(items) : [];
          if (!cols.length) hideScroller();
          else setupCollage(cols);
        })
        .catch(hideScroller);
    },
    { rootMargin: '900px 0px', threshold: 0 },
  );
  bootIO.observe(section);
}
