import {
  CAROUSEL_SPRING,
  clamp,
  computeSlideVisuals,
  resolveMediaPlaybackActive,
  resolveSwipeTarget,
  stepCarouselSpring,
} from '../lib/carousel';
import { isArrowControlFocused, scheduleIdle, type LiveAnnouncer } from '../lib/dom';
import { isConstrainedNetwork, type MotionController } from '../lib/motion';
import { createAerialAtmosphere, type AtmosphereRunner } from './aerial-atmosphere';
import { createNiftymintsScene } from './niftymints-scene';

interface SlideNode {
  card: HTMLElement;
  plate: HTMLElement | null;
  filterTarget: HTMLElement;
  parallaxLayers: HTMLElement[];
  caption: HTMLElement;
  tickBtn: HTMLButtonElement;
  title: string;
  video: HTMLVideoElement | null;
  atmosphere: AtmosphereRunner | null;
  isMosaic: boolean;
}

interface DragTracker {
  startX: number;
  startY: number;
  startScroll: number;
  startIdx: number;
  curX: number;
  lastX: number;
  lastT: number;
  vel: number;
  velT: number;
  pointerId?: number;
}

function createTracker(x: number, y: number, scroll: number, idx: number, pointerId?: number): DragTracker {
  const now = performance.now();
  return { startX: x, startY: y, startScroll: scroll, startIdx: idx, curX: x, lastX: x, lastT: now, vel: 0, velT: now, pointerId };
}

function reanchorTracker(tr: DragTracker, x: number, scroll: number, idx: number): void {
  const now = performance.now();
  const dx = x - tr.startX;
  const trim = Math.sign(dx) * Math.min(8, Math.abs(dx));
  const dt = now - tr.lastT;
  tr.startX = tr.startX + trim;
  tr.startScroll = scroll;
  tr.startIdx = idx;
  tr.curX = x;
  tr.vel = dt >= 4 ? clamp((x - tr.lastX) / dt, -4, 4) : 0;
  tr.velT = now;
  tr.lastX = x;
  tr.lastT = now;
}

function sampleDrag(tr: DragTracker, x: number): void {
  const now = performance.now();
  const dt = now - tr.lastT;
  tr.curX = x;
  if (dt >= 4) {
    const inst = clamp((x - tr.lastX) / dt, -4, 4);
    tr.vel = dt > 110 ? inst : 0.65 * inst + 0.35 * tr.vel;
    tr.velT = now;
    tr.lastX = x;
    tr.lastT = now;
  }
}

export function mountWorkGallery(motion: MotionController, announce: LiveAnnouncer): void {
  const rail = document.getElementById('rail');
  const captionBand = document.getElementById('captionBand');
  const captionStage = document.getElementById('captionStage');
  const railTicks = document.getElementById('railTicks');
  if (!rail || !captionBand || !captionStage || !railTicks) return;

  const cards = Array.from(rail.querySelectorAll<HTMLElement>('[data-card]'));
  const captions = Array.from(captionStage.querySelectorAll<HTMLElement>('.caption-item'));
  const tickBtns = Array.from(railTicks.querySelectorAll<HTMLButtonElement>('.tick-btn'));
  if (!cards.length || cards.length !== captions.length || cards.length !== tickBtns.length) return;

  const plateToAtmosphere = new Map<Element, AtmosphereRunner>();

  const nodes: SlideNode[] = cards.map((card, index) => {
    const plate = card.querySelector<HTMLElement>('.plate');
    const isMosaic = Boolean(plate?.classList.contains('is-mosaic'));
    const filterTarget = (isMosaic ? card.querySelector<HTMLElement>('.mosaic-grid') : card.querySelector<HTMLElement>('.plate-media')) ?? card;
    const parallaxLayers = isMosaic ? Array.from(card.querySelectorAll<HTMLElement>('.sub-media')) : [filterTarget];
    const caption = captions[index]!;
    const tickBtn = tickBtns[index]!;
    const title = caption.querySelector('.caption-title')?.textContent?.trim() ?? '';

    const video = card.querySelector<HTMLVideoElement>('video');
    if (video) {
      video.muted = true;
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
    }

    const atmosphereCanvas = card.querySelector<HTMLCanvasElement>('.plate-atmosphere');
    const asciiCanvas = card.querySelector<HTMLCanvasElement>('.plate-ascii');
    const atmosphere = atmosphereCanvas
      ? createAerialAtmosphere(card, card.querySelector<HTMLImageElement>('img'), atmosphereCanvas, motion.isReduced())
      : asciiCanvas
        ? createNiftymintsScene(asciiCanvas, motion.isReduced())
        : null;
    if (plate && atmosphere) plateToAtmosphere.set(plate, atmosphere);

    return { card, plate, filterTarget, parallaxLayers, caption, tickBtn, title, video, atmosphere, isMosaic };
  });

  let activeIdx = 0, glideTargetIdx: number | null = null, glideVel = 0;
  let isRailOnScreen = true, isRailKeyboardInView = false, isMediaInView = false;
  let glideRaf = 0, visualRaf = 0, railVw = 0, stepW = 1, scrollNormY = 0;
  let cardCenters: number[] = [], cardDests: number[] = [];

  const captionWheel = {
    timer: 0, active: false, startIdx: 0, sumX: 0, peak: 0,
    lastAbs: 0, lastSign: 0, lastT: 0, lastEventT: 0, vel: 0, snappedUntil: 0,
  };

  function cancelCaptionWheel(snapIfActive = false): void {
    window.clearTimeout(captionWheel.timer);
    captionWheel.timer = 0;
    const wasActive = captionWheel.active;
    captionWheel.active = false;
    if (wasActive) {
      rail!.style.scrollSnapType = '';
      if (snapIfActive) smoothGlideTo(activeIdx);
    }
  }

  function measureLayout(): void {
    railVw = rail!.clientWidth;
    if (!railVw) return;
    stepW = nodes.length > 1 ? Math.max(1, nodes[1]!.card.offsetLeft - nodes[0]!.card.offsetLeft) : Math.max(1, nodes[0]!.card.offsetWidth);
    const widths = nodes.map((n) => n.card.offsetWidth);
    cardCenters = nodes.map((n, i) => n.card.offsetLeft + (widths[i] ?? 0) / 2);
    cardDests = nodes.map((n, i) => n.card.offsetLeft - (railVw - (widths[i] ?? 0)) / 2);
  }

  function updateRailScrollY(): void {
    if (motion.isReduced()) { scrollNormY = 0; return; }
    const rect = rail!.getBoundingClientRect();
    const vh = window.innerHeight || 1;
    scrollNormY = clamp((rect.top + rect.height * 0.5 - vh * 0.5) / (vh * 0.65), -1, 1);
  }

  function syncMediaPlayback(): void {
    const reduced = motion.isReduced();
    const saveData = isConstrainedNetwork();
    nodes.forEach((node, idx) => {
      const isActiveInView = isMediaInView && !document.hidden && idx === activeIdx;
      node.atmosphere?.setRunning(isActiveInView);
      if (!node.video) return;
      if (!reduced && isActiveInView && !saveData) {
        if (node.video.preload === 'none') node.video.preload = 'metadata';
        if (node.video.paused) node.video.play().catch(() => {});
      } else if (!node.video.paused) {
        node.video.pause();
      }
    });
  }

  const introText = document.querySelector<HTMLElement>('.intro-body');
  const captionBar = captionStage.parentElement ?? captionStage;

  function updateMediaVisibility(): void {
    const card = rail!.getBoundingClientRect();
    const captionBottom = captionBar.getBoundingClientRect().top + captionStage!.offsetHeight;
    const next = resolveMediaPlaybackActive({
      currentlyPlaying: isMediaInView,
      cardTop: card.top,
      cardHeight: card.height,
      captionExtent: Math.max(0, captionBottom - card.bottom),
      introOffset: introText ? card.top - introText.getBoundingClientRect().top : Number.POSITIVE_INFINITY,
      scrollY: window.scrollY,
      viewportHeight: window.innerHeight || 0,
    });
    if (next === isMediaInView) return;
    isMediaInView = next;
    syncMediaPlayback();
  }

  function renderVisuals(): void {
    if (visualRaf) { cancelAnimationFrame(visualRaf); visualRaf = 0; }
    if (!railVw) measureLayout();
    if (!railVw) return;
    const viewCenter = rail!.scrollLeft + railVw / 2;
    const reduced = motion.isReduced();

    let nearest = 0, nearestDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!;
      const offset = ((cardCenters[i] ?? 0) - viewCenter) / stepW;
      const absO = Math.abs(offset);
      if (absO < nearestDist) { nearestDist = absO; nearest = i; }

      const v = computeSlideVisuals({
        offset, scrollNormY, isMosaic: node.isMosaic, reducedMotion: reduced,
      });

      if (!reduced) {
        const tx = `translate3d(${v.parallaxX.toFixed(3)}%, ${v.parallaxY.toFixed(3)}%, 0)`;
        for (const layer of node.parallaxLayers) layer.style.transform = tx;
        node.atmosphere?.setRailParallax?.(v.parallaxX, v.parallaxY, absO < 0.9);
      } else {
        for (const layer of node.parallaxLayers) layer.style.transform = '';
      }

      node.filterTarget.classList.toggle('has-focus-filter', !v.clearFilter);
      if (v.clearFilter) node.filterTarget.style.removeProperty('--focus-t');
      else node.filterTarget.style.setProperty('--focus-t', v.focusT.toFixed(4));

      node.caption.style.opacity = v.captionOpacity.toFixed(3);
      node.caption.style.transform = reduced ? '' : `translate3d(${v.captionX.toFixed(1)}px, 0, 0)`;
    }

    if (nearest !== activeIdx) {
      activeIdx = nearest;
      const focusedEl = document.activeElement;
      nodes.forEach((node, idx) => {
        const active = idx === activeIdx;
        node.card.dataset.active = active ? 'true' : 'false';
        node.caption.classList.toggle('is-active', active);
        if (!active && focusedEl && node.caption.contains(focusedEl)) {
          nodes[activeIdx]?.tickBtn.focus({ preventScroll: true });
        }
        node.caption.inert = !active;
        if (active) { node.caption.removeAttribute('aria-hidden'); node.tickBtn.setAttribute('aria-current', 'step'); }
        else { node.caption.setAttribute('aria-hidden', 'true'); node.tickBtn.removeAttribute('aria-current'); }
      });
      syncMediaPlayback();
    }
  }

  function scheduleVisuals(): void {
    if (!visualRaf) visualRaf = requestAnimationFrame(() => { visualRaf = 0; renderVisuals(); });
  }

  function cancelGlide(restoreSnap = true): void {
    cancelCaptionWheel();
    glideTargetIdx = null;
    glideVel = 0;
    if (glideRaf) {
      cancelAnimationFrame(glideRaf);
      glideRaf = 0;
    }
    if (restoreSnap) rail!.style.scrollSnapType = '';
  }

  function smoothGlideTo(index: number, initialVelPxPerSec?: number): void {
    if (!railVw) measureLayout();
    const target = clamp(index, 0, nodes.length - 1);
    const maxScroll = Math.max(0, rail!.scrollWidth - rail!.clientWidth);
    const dest = clamp(cardDests[target] ?? 0, 0, maxScroll);
    const inheritedVel = initialVelPxPerSec ?? (glideRaf ? glideVel : 0);

    if (motion.isReduced()) {
      cancelGlide(true);
      rail!.scrollLeft = dest;
      renderVisuals();
      return;
    }

    cancelGlide(false);
    let pos = clamp(rail!.scrollLeft, 0, maxScroll);
    let vel = clamp(inheritedVel, -CAROUSEL_SPRING.maxVelocity, CAROUSEL_SPRING.maxVelocity);
    if ((pos <= 0.5 && dest <= 0.5 && vel < 0) || (pos >= maxScroll - 0.5 && dest >= maxScroll - 0.5 && vel > 0)) vel = 0;
    if (Math.abs(dest - pos) < 0.5 && Math.abs(vel) < 5) {
      rail!.scrollLeft = dest;
      rail!.style.scrollSnapType = '';
      renderVisuals();
      return;
    }

    glideTargetIdx = target;
    glideVel = vel;
    rail!.style.scrollSnapType = 'none';
    let lastTime = performance.now();

    const step = (now: number) => {
      const next = stepCarouselSpring(pos, vel, dest, (now - lastTime) / 1000);
      lastTime = now;
      pos = clamp(next.pos, 0, maxScroll);
      vel = pos !== next.pos ? 0 : next.vel;
      glideVel = vel;

      const settled =
        next.settled ||
        (Math.abs(dest - pos) < CAROUSEL_SPRING.positionEpsilon && Math.abs(vel) < CAROUSEL_SPRING.velocityEpsilon);
      if (settled) {
        rail!.scrollLeft = dest;
        glideRaf = 0;
        glideTargetIdx = null;
        glideVel = 0;
        rail!.style.scrollSnapType = '';
        renderVisuals();
        return;
      }

      rail!.scrollLeft = pos;
      renderVisuals();
      glideRaf = requestAnimationFrame(step);
    };
    glideRaf = requestAnimationFrame(step);
  }

  function finishSwipe(tr: DragTracker, endX = tr.curX): void {
    if (!railVw) measureLayout();
    const { target, scrollVelPxPerSec } = resolveSwipeTarget({
      startIndex: tr.startIdx,
      totalDx: endX - tr.startX,
      releaseVelPxPerMs: performance.now() - tr.velT > 110 ? 0 : tr.vel,
      scrollLeft: rail!.scrollLeft,
      cardDestinations: cardDests,
      stepWidth: stepW,
    });
    smoothGlideTo(target, scrollVelPxPerSec);
  }

  const goToSlide = (idx: number) => {
    smoothGlideTo(idx);
    announce(`Slide ${idx + 1} of ${nodes.length}: ${nodes[idx]!.title}`);
  };

  let mouseDrag: DragTracker | null = null;
  let dragMoved = false, suppressClick = false, suppressTimer = 0;

  function endMouseDrag(event?: Event): void {
    if (!mouseDrag) return;
    if (event instanceof PointerEvent) {
      if (event.pointerType && event.pointerType !== 'mouse') return;
      if (mouseDrag.pointerId !== undefined && event.pointerId !== mouseDrag.pointerId) return;
    }
    const tr = mouseDrag;
    mouseDrag = null;
    rail!.classList.remove('is-dragging');
    if (tr.pointerId !== undefined && rail!.hasPointerCapture(tr.pointerId)) {
      try { rail!.releasePointerCapture(tr.pointerId); } catch {}
    }
    if (!dragMoved) return;
    const endX = event instanceof PointerEvent && event.type === 'pointerup' ? event.clientX : tr.curX;
    if (event instanceof PointerEvent && event.type === 'pointerup' && endX !== tr.lastX) sampleDrag(tr, endX);
    finishSwipe(tr, endX);
    window.clearTimeout(suppressTimer);
    suppressTimer = window.setTimeout(() => {
      suppressTimer = 0;
      dragMoved = false;
      suppressClick = false;
    }, 160);
  }

  rail.addEventListener('pointerdown', (event) => {
    if (event.pointerType !== 'mouse' || event.button !== 0) return;
    cancelCaptionWheel(true);
    window.clearTimeout(suppressTimer);
    suppressTimer = 0;
    dragMoved = false;
    suppressClick = false;
    mouseDrag = createTracker(event.clientX, event.clientY, rail.scrollLeft, activeIdx, event.pointerId);
  });

  window.addEventListener('pointermove', (event) => {
    if (!mouseDrag || event.pointerType !== 'mouse') return;
    if (mouseDrag.pointerId !== undefined && event.pointerId !== mouseDrag.pointerId) return;
    if (event.buttons === 0) { endMouseDrag(event); return; }
    if (!dragMoved && Math.abs(event.clientX - mouseDrag.startX) > 8) {
      cancelGlide(false);
      dragMoved = true;
      suppressClick = true;
      reanchorTracker(mouseDrag, event.clientX, rail.scrollLeft, activeIdx);
      rail.style.scrollSnapType = 'none';
      rail.classList.add('is-dragging');
      try { rail.setPointerCapture(event.pointerId); } catch {}
    }
    if (!dragMoved) return;
    sampleDrag(mouseDrag, event.clientX);
    rail.scrollLeft = mouseDrag.startScroll - (event.clientX - mouseDrag.startX);
    scheduleVisuals();
  });

  let touchDrag: DragTracker | null = null;
  let touchLock: 'h' | 'v' | null = null;

  function endCaptionTouch(): void {
    if (!touchDrag) return;
    const tr = touchDrag, horiz = touchLock === 'h';
    touchDrag = null;
    touchLock = null;
    if (horiz) finishSwipe(tr);
  }

  captionBand.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1 || (e.target instanceof Element && e.target.closest('button'))) {
      endCaptionTouch();
      return;
    }
    cancelCaptionWheel(true);
    const t = e.touches[0]!;
    touchLock = null;
    touchDrag = createTracker(t.clientX, t.clientY, rail.scrollLeft, activeIdx);
  }, { passive: true });

  captionBand.addEventListener('touchmove', (e) => {
    if (!touchDrag) return;
    if (e.touches.length !== 1) { endCaptionTouch(); return; }
    const t = e.touches[0]!;
    const dx = t.clientX - touchDrag.startX, dy = t.clientY - touchDrag.startY;
    if (!touchLock) {
      if (Math.hypot(dx, dy) < 8) return;
      touchLock = Math.abs(dx) >= Math.abs(dy) ? 'h' : 'v';
      if (touchLock === 'h') {
        cancelGlide(false);
        reanchorTracker(touchDrag, t.clientX, rail.scrollLeft, activeIdx);
        rail.style.scrollSnapType = 'none';
      }
    }
    if (touchLock !== 'h') return;
    e.preventDefault();
    sampleDrag(touchDrag, t.clientX);
    rail.scrollLeft = touchDrag.startScroll - (t.clientX - touchDrag.startX);
    scheduleVisuals();
  }, { passive: false });

  captionBand.addEventListener('touchend', endCaptionTouch, { passive: true });
  captionBand.addEventListener('touchcancel', endCaptionTouch, { passive: true });

  function commitCaptionWheel(): void {
    window.clearTimeout(captionWheel.timer);
    captionWheel.timer = 0;
    if (!captionWheel.active) return;
    captionWheel.active = false;
    renderVisuals();
    let target = activeIdx;
    const dir = Math.sign(captionWheel.sumX);
    const hasIntent = Math.abs(captionWheel.sumX) > 28 || captionWheel.peak > 9;
    if (hasIntent && dir !== 0 && (dir > 0 ? target <= captionWheel.startIdx : target >= captionWheel.startIdx)) {
      target = clamp(captionWheel.startIdx + dir, 0, nodes.length - 1);
    }
    captionWheel.snappedUntil = performance.now() + 420;
    smoothGlideTo(target, captionWheel.vel);
  }

  captionBand.addEventListener('wheel', (e) => {
    const eDx = e.deltaMode === 1 ? e.deltaX * 40 : e.deltaX;
    const eDy = e.deltaMode === 1 ? e.deltaY * 40 : e.deltaY;
    const rawDx = Math.abs(eDx) > Math.abs(eDy) ? eDx : e.shiftKey ? eDy : 0;
    if (Math.abs(rawDx) < 0.5) return;
    e.preventDefault();

    const now = performance.now(), absDx = Math.abs(rawDx), sign = Math.sign(rawDx);
    const dtSinceLast = now - captionWheel.lastEventT;
    captionWheel.lastEventT = now;
    if (!captionWheel.active && now < captionWheel.snappedUntil) {
      const fresh =
        (sign !== captionWheel.lastSign && absDx > 4) ||
        (absDx > captionWheel.lastAbs + 5 && absDx > 8) ||
        (dtSinceLast >= 80 && absDx > 8);
      captionWheel.lastAbs = absDx;
      if (!fresh) {
        if (dtSinceLast < 80) captionWheel.snappedUntil = Math.max(captionWheel.snappedUntil, now + 180);
        return;
      }
    }
    if (!captionWheel.active) {
      const baseIdx = glideTargetIdx ?? activeIdx;
      cancelGlide(false);
      captionWheel.active = true;
      captionWheel.startIdx = baseIdx;
      captionWheel.sumX = 0;
      captionWheel.peak = 0;
      captionWheel.vel = 0;
      captionWheel.lastT = now;
      rail.style.scrollSnapType = 'none';
    }
    captionWheel.vel = captionWheel.vel * 0.5 + (rawDx / Math.max(8, now - captionWheel.lastT)) * 500;
    captionWheel.lastT = now;
    captionWheel.lastAbs = absDx;
    captionWheel.lastSign = sign;
    captionWheel.sumX += rawDx;
    if (absDx > captionWheel.peak) captionWheel.peak = absDx;

    rail.scrollLeft += rawDx;
    scheduleVisuals();

    if (captionWheel.peak >= 8 && Math.abs(captionWheel.sumX) >= 32 && absDx < captionWheel.peak * 0.45) {
      commitCaptionWheel();
      return;
    }
    window.clearTimeout(captionWheel.timer);
    captionWheel.timer = window.setTimeout(commitCaptionWheel, 65);
  }, { passive: false });

  const preventDrag = (e: DragEvent) => e.preventDefault();
  rail.addEventListener('lostpointercapture', endMouseDrag);
  for (const evt of ['pointerup', 'pointercancel', 'blur'] as const) window.addEventListener(evt, endMouseDrag);
  rail.addEventListener('dragstart', preventDrag);
  captionBand.addEventListener('dragstart', preventDrag);

  nodes.forEach((node, idx) => {
    node.tickBtn.addEventListener('click', () => goToSlide(idx));
    node.card.addEventListener('click', () => {
      if (!suppressClick && !dragMoved && idx !== (glideTargetIdx ?? activeIdx)) goToSlide(idx);
    });
  });

  const onTickKeyDown = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    const focusedIdx = tickBtns.indexOf(document.activeElement as HTMLButtonElement);
    const baseIdx = focusedIdx >= 0 ? focusedIdx : (glideTargetIdx ?? activeIdx);
    const next =
      e.key === 'ArrowRight' ? Math.min(nodes.length - 1, baseIdx + 1) :
      e.key === 'ArrowLeft' ? Math.max(0, baseIdx - 1) :
      e.key === 'Home' ? 0 :
      e.key === 'End' ? nodes.length - 1 : null;
    if (next === null) return;
    e.preventDefault();
    e.stopPropagation();
    nodes[next]?.tickBtn.focus();
    if (next !== (glideTargetIdx ?? activeIdx)) goToSlide(next);
  };

  const onDocumentKeyDown = (e: KeyboardEvent) => {
    if (!isRailKeyboardInView || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    if ((e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') || isArrowControlFocused()) return;
    const baseIdx = glideTargetIdx ?? activeIdx;
    const next = e.key === 'ArrowRight' ? Math.min(nodes.length - 1, baseIdx + 1) : Math.max(0, baseIdx - 1);
    e.preventDefault();
    if (next !== baseIdx) goToSlide(next);
  };

  railTicks.addEventListener('keydown', onTickKeyDown);
  document.addEventListener('keydown', onDocumentKeyDown);
  rail.addEventListener('scroll', scheduleVisuals, { passive: true });
  rail.addEventListener('wheel', (e) => {
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || (e.shiftKey && e.deltaY !== 0)) cancelGlide();
  }, { passive: true });
  rail.addEventListener('touchstart', () => cancelGlide(), { passive: true });
  window.addEventListener('scroll', () => {
    if (!isRailOnScreen) return;
    updateMediaVisibility();
    if (!motion.isReduced()) { updateRailScrollY(); scheduleVisuals(); }
  }, { passive: true });
  window.addEventListener('resize', updateMediaVisibility, { passive: true });

  let lastRailWidth = 0;
  const ro = new ResizeObserver((entries) => {
    let railResized = false;
    let plateResized = false;
    for (const entry of entries) {
      if (entry.target === rail) {
        const nextWidth = rail.clientWidth;
        if (!nextWidth || nextWidth === lastRailWidth) continue;
        const hadLayout = lastRailWidth > 0;
        lastRailWidth = nextWidth;
        if (hadLayout) railResized = true;
      } else {
        plateResized = true;
        plateToAtmosphere.get(entry.target)?.resize();
      }
    }
    if (railResized) {
      const target = glideTargetIdx ?? activeIdx;
      cancelGlide();
      measureLayout();
      updateRailScrollY();
      rail.scrollLeft = cardDests[target] ?? 0;
      renderVisuals();
    } else if (plateResized && !motion.isReduced()) {
      updateRailScrollY();
      scheduleVisuals();
    }
  });
  ro.observe(rail);
  for (const node of nodes) if (node.plate) ro.observe(node.plate);

  new IntersectionObserver(
    (entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      isRailOnScreen = entry.isIntersecting;
      isRailKeyboardInView = entry.intersectionRatio >= 0.5;
      updateMediaVisibility();
    },
    { threshold: [0, 0.5] },
  ).observe(rail);
  document.addEventListener('visibilitychange', syncMediaPlayback);
  motion.subscribe((reduced) => {
    cancelGlide();
    for (const node of nodes) node.atmosphere?.setReducedMotion(reduced);
    updateRailScrollY(); renderVisuals(); syncMediaPlayback();
  });

  lastRailWidth = rail.clientWidth;
  measureLayout();
  updateRailScrollY();
  rail.scrollLeft = cardDests[0] ?? 0;
  renderVisuals();
  syncMediaPlayback();

  const heroVideo = nodes[0]?.video;
  if (heroVideo) {
    const warmHeroVideo = () => {
      if (document.hidden || activeIdx !== 0 || motion.isReduced() || isConstrainedNetwork()) return;
      if (heroVideo.preload !== 'none' || heroVideo.readyState > 0 || !heroVideo.paused) return;
      heroVideo.preload = 'auto';
      heroVideo.load();
    };
    const onLoaded = () => {
      if (document.hidden) {
        const onVisible = () => {
          if (document.hidden) return;
          document.removeEventListener('visibilitychange', onVisible);
          scheduleIdle(warmHeroVideo, 1500, 200);
        };
        document.addEventListener('visibilitychange', onVisible);
        return;
      }
      scheduleIdle(warmHeroVideo, 1500, 200);
    };
    if (document.readyState === 'complete') onLoaded();
    else window.addEventListener('load', onLoaded, { once: true });
  }
}
