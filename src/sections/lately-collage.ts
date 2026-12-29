import { clamp, stepCarouselSpring } from '../lib/carousel';
import {
  formatLatelyColophon,
  packCollageColumns,
  type CollageColumn,
  type LatelyItem,
} from '../lib/collage';
import { isArrowControlFocused } from '../lib/dom';
import { isConstrainedNetwork, type MotionController } from '../lib/motion';

interface MouseDrag {
  pointerId: number;
  startX: number;
  startScroll: number;
  lastX: number;
  lastT: number;
  vel: number;
  moved: boolean;
}

function parseLatelyPayload(payload: unknown): LatelyItem[] {
  const raw = payload && typeof payload === 'object' ? (payload as { items?: unknown }).items : null;
  if (!Array.isArray(raw)) return [];
  const valid: LatelyItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Partial<LatelyItem>;
    if (typeof item.id !== 'string' || typeof item.src !== 'string') continue;
    const id = item.id.trim();
    const src = item.src.trim();
    if (!id || !src) continue;
    const videoSrc = typeof item.videoSrc === 'string' && item.videoSrc.trim().length > 0 ? item.videoSrc.trim() : undefined;
    const w = typeof item.w === 'number' && Number.isFinite(item.w) && item.w > 0 ? item.w : 1200;
    const h = typeof item.h === 'number' && Number.isFinite(item.h) && item.h > 0 ? item.h : 1600;
    valid.push({
      id,
      src,
      ...(videoSrc ? { videoSrc } : {}),
      w,
      h,
      isoDate: typeof item.isoDate === 'string' ? item.isoDate : '',
      date: typeof item.date === 'string' ? item.date : '',
      ts: typeof item.ts === 'number' && Number.isFinite(item.ts) ? item.ts : 0,
      alt: typeof item.alt === 'string' ? item.alt : '',
    });
  }
  return valid;
}

function createPhotoTile(item: LatelyItem, delayMs: number, isWide: boolean): HTMLElement {
  const figure = document.createElement('figure');
  figure.className = isWide ? 'photo-tile tile-wide' : 'photo-tile';
  figure.style.setProperty('--c-delay', `${delayMs}ms`);

  const img = document.createElement('img');
  img.src = item.src;
  img.alt = item.videoSrc ? '' : (item.alt || (item.date ? `Personal photo taken ${item.date}` : 'Personal photo'));
  if (item.videoSrc) img.setAttribute('aria-hidden', 'true');
  img.loading = 'lazy';
  img.decoding = 'async';
  img.draggable = false;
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
    video.setAttribute('aria-label', item.alt || (item.date ? `Clip from ${item.date}` : 'Personal video clip'));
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
    video.addEventListener('error', () => video.classList.remove('is-ready'));
    figure.append(video);
  }

  if (item.date) {
    const caption = document.createElement('figcaption');
    caption.className = 'photo-date';
    caption.textContent = item.date;
    figure.append(caption);
  }
  return figure;
}

function buildColumnEl(col: CollageColumn, counter: { value: number }): HTMLElement {
  const el = document.createElement('div');
  el.className = `collage-col ${col.kind}`;
  const add = (item: LatelyItem, wide: boolean) => {
    el.append(createPhotoTile(item, Math.min(counter.value++, 10) * 32, wide));
  };
  if (col.kind === 'col-land-top' && col.wide) {
    add(col.wide, true);
    for (const item of col.items) add(item, false);
  } else if (col.kind === 'col-land-bot' && col.wide) {
    for (const item of col.items) add(item, false);
    add(col.wide, true);
  } else {
    for (const item of col.items) add(item, false);
  }
  return el;
}

export function mountLatelyCollage(motion: MotionController): void {
  const section = document.getElementById('latelySection');
  const scroller = document.getElementById('collageScroller');
  const track = document.getElementById('collageTrack');
  const footer = document.getElementById('collageFooter');
  const colophon = document.getElementById('collageColophon');
  const prevBtn = document.getElementById('collagePrev') as HTMLButtonElement | null;
  const nextBtn = document.getElementById('collageNext') as HTMLButtonElement | null;
  if (!section || !scroller || !track) return;

  const hideScroller = () => {
    scroller.hidden = true;
    if (footer) footer.hidden = true;
    section.classList.add('is-empty');
  };

  function setupCollage(items: readonly LatelyItem[], columns: readonly CollageColumn[]): void {
    scroller!.hidden = false;
    if (footer) footer.hidden = false;
    if (colophon) colophon.textContent = formatLatelyColophon(items);
    section!.classList.remove('is-empty');

    let isVisible = false;
    let isKeyboardInView = false;
    let hoveredTile: HTMLElement | null = null;
    let activeDateTile: HTMLElement | null = null;
    let activeDateScrollLeft = 0;
    let activeDateTimer = 0;
    let lastTilePointerType = 'mouse';
    let mouseDrag: MouseDrag | null = null;
    let coastPos = 0;
    let coastVel = 0;
    let coastLastNow = 0;
    let coastRaf = 0;
    let springTarget: number | null = null;
    let springPos = 0;
    let springVel = 0;
    let springLastNow = 0;
    let springRaf = 0;
    let arrowRaf = 0;

    const frag = document.createDocumentFragment();
    const counter = { value: 0 };
    for (const col of columns) frag.append(buildColumnEl(col, counter));
    track!.replaceChildren(frag);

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

    for (const video of track!.querySelectorAll<HTMLVideoElement>('video')) videoIO.observe(video);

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

    const clearHover = () => {
      if (hoveredTile) {
        hoveredTile.classList.remove('is-hovered');
        hoveredTile = null;
      }
    };

    const setActiveDateTile = (tile: HTMLElement | null) => {
      window.clearTimeout(activeDateTimer);
      activeDateTimer = 0;
      if (activeDateTile && activeDateTile !== tile) activeDateTile.classList.remove('is-date-shown');
      activeDateTile = tile && tile.isConnected ? tile : null;
      if (activeDateTile) {
        activeDateTile.classList.add('is-date-shown');
        activeDateScrollLeft = scroller!.scrollLeft;
        activeDateTimer = window.setTimeout(() => setActiveDateTile(null), 3500);
      }
    };

    const stopCoast = () => {
      coastVel = 0;
      coastLastNow = 0;
      if (coastRaf) {
        cancelAnimationFrame(coastRaf);
        coastRaf = 0;
      }
    };

    const stopSpring = () => {
      springTarget = null;
      springVel = 0;
      springLastNow = 0;
      if (springRaf) {
        cancelAnimationFrame(springRaf);
        springRaf = 0;
      }
    };

    const syncArrows = () => {
      arrowRaf = 0;
      const maxScroll = Math.max(0, scroller!.scrollWidth - scroller!.clientWidth);
      const prevDisabled = scroller!.scrollLeft <= 2;
      const nextDisabled = maxScroll <= 2 || scroller!.scrollLeft >= maxScroll - 2;
      if (prevBtn && !prevDisabled) prevBtn.disabled = false;
      if (nextBtn && !nextDisabled) nextBtn.disabled = false;
      if (prevBtn && prevDisabled && document.activeElement === prevBtn && nextBtn && !nextDisabled) {
        nextBtn.focus({ preventScroll: true });
      } else if (nextBtn && nextDisabled && document.activeElement === nextBtn && prevBtn && !prevDisabled) {
        prevBtn.focus({ preventScroll: true });
      }
      if (prevBtn) prevBtn.disabled = prevDisabled;
      if (nextBtn) nextBtn.disabled = nextDisabled;
    };

    const scheduleArrowSync = () => {
      if (!arrowRaf) arrowRaf = requestAnimationFrame(syncArrows);
    };

    const springFrame = (now: number) => {
      springRaf = 0;
      if (springTarget === null || mouseDrag || document.hidden) {
        stopSpring();
        return;
      }
      if (!springLastNow) springLastNow = now;
      const dt = Math.min((now - springLastNow) / 1000, 0.05);
      springLastNow = now;
      const maxScroll = Math.max(0, scroller!.scrollWidth - scroller!.clientWidth);
      const dest = clamp(springTarget, 0, maxScroll);
      const next = stepCarouselSpring(springPos, springVel, dest, dt);
      springPos = clamp(next.pos, 0, maxScroll);
      springVel = next.vel;
      scroller!.scrollLeft = springPos;
      if (next.settled) {
        stopSpring();
        scheduleArrowSync();
        return;
      }
      springRaf = requestAnimationFrame(springFrame);
    };

    const stepBy = (dir: -1 | 1) => {
      stopCoast();
      clearHover();
      setActiveDateTile(null);
      const maxScroll = Math.max(0, scroller!.scrollWidth - scroller!.clientWidth);
      if (maxScroll <= 2) return;
      const dist = Math.max(220, Math.round(scroller!.clientWidth * 0.72));
      const base = springTarget ?? scroller!.scrollLeft;
      const target = clamp(base + dir * dist, 0, maxScroll);
      if (motion.isReduced()) {
        stopSpring();
        scroller!.scrollLeft = target;
        scheduleArrowSync();
        return;
      }
      if (springTarget === null) {
        springPos = scroller!.scrollLeft;
        springVel = 0;
        springLastNow = 0;
      }
      springTarget = target;
      if (!springRaf) springRaf = requestAnimationFrame(springFrame);
    };

    const arrowPulseTimers = new WeakMap<HTMLButtonElement, number>();
    const pulseArrow = (btn: HTMLButtonElement | null) => {
      if (!btn || btn.disabled) return;
      window.clearTimeout(arrowPulseTimers.get(btn));
      btn.classList.add('is-pressed');
      arrowPulseTimers.set(btn, window.setTimeout(() => {
        btn.classList.remove('is-pressed');
        arrowPulseTimers.delete(btn);
      }, 180));
    };

    const coastFrame = (now: number) => {
      coastRaf = 0;
      if (mouseDrag || document.hidden || Math.abs(coastVel) <= 8) {
        stopCoast();
        return;
      }
      if (!coastLastNow) coastLastNow = now;
      const dt = Math.min((now - coastLastNow) / 1000, 0.05);
      coastLastNow = now;
      const maxScroll = Math.max(0, scroller!.scrollWidth - scroller!.clientWidth);
      coastPos = clamp(coastPos + coastVel * dt, 0, maxScroll);
      scroller!.scrollLeft = coastPos;
      if (coastPos <= 0 || coastPos >= maxScroll) {
        stopCoast();
        return;
      }
      coastVel *= Math.pow(0.055, dt);
      coastRaf = requestAnimationFrame(coastFrame);
    };

    const tileAt = (target: EventTarget | null) =>
      target instanceof Element ? target.closest<HTMLElement>('.photo-tile') : null;

    track!.addEventListener('pointerover', (e) => {
      if (e.pointerType !== 'mouse' || mouseDrag || Math.abs(coastVel) > 40 || Math.abs(springVel) > 40) return;
      const tile = tileAt(e.target);
      if (!tile || tile === hoveredTile) return;
      clearHover();
      hoveredTile = tile;
      hoveredTile.classList.add('is-hovered');
    });

    track!.addEventListener('pointerout', (e) => {
      if (e.pointerType === 'mouse' && hoveredTile && tileAt(e.relatedTarget) !== hoveredTile) clearHover();
    });

    track!.addEventListener('pointerdown', (e) => {
      if (tileAt(e.target)) lastTilePointerType = e.pointerType || 'mouse';
    });

    track!.addEventListener('click', (e) => {
      if (lastTilePointerType === 'mouse') return;
      const tile = tileAt(e.target);
      if (tile) setActiveDateTile(activeDateTile === tile ? null : tile);
    });

    document.addEventListener('pointerdown', (e) => {
      if (activeDateTile && !tileAt(e.target)) setActiveDateTile(null);
    });

    scroller!.addEventListener('pointerleave', clearHover);

    scroller!.addEventListener(
      'scroll',
      () => {
        if (activeDateTile && Math.abs(scroller!.scrollLeft - activeDateScrollLeft) > 8) setActiveDateTile(null);
        scheduleArrowSync();
      },
      { passive: true },
    );

    function endMouseDrag(event?: Event): void {
      if (!mouseDrag) return;
      if (event instanceof PointerEvent && event.pointerId !== mouseDrag.pointerId) return;
      const drag = mouseDrag;
      mouseDrag = null;
      scroller!.classList.remove('is-dragging');
      if (scroller!.hasPointerCapture(drag.pointerId)) {
        try { scroller!.releasePointerCapture(drag.pointerId); } catch {}
      }
      const stale = performance.now() - drag.lastT > 90;
      if (drag.moved && !stale && !motion.isReduced() && Math.abs(drag.vel) > 60) {
        coastPos = scroller!.scrollLeft;
        coastVel = drag.vel;
        coastLastNow = 0;
        coastRaf = requestAnimationFrame(coastFrame);
      }
    }

    scroller!.addEventListener('touchstart', () => { stopCoast(); stopSpring(); }, { passive: true });

    scroller!.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'mouse' || e.button !== 0) return;
      stopCoast();
      stopSpring();
      clearHover();
      setActiveDateTile(null);
      mouseDrag = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startScroll: scroller!.scrollLeft,
        lastX: e.clientX,
        lastT: performance.now(),
        vel: 0,
        moved: false,
      };
      scroller!.classList.add('is-dragging');
      try { scroller!.setPointerCapture(e.pointerId); } catch {}
    });

    window.addEventListener('pointermove', (e) => {
      if (!mouseDrag || e.pointerId !== mouseDrag.pointerId) return;
      if (e.buttons === 0) { endMouseDrag(e); return; }
      const dx = e.clientX - mouseDrag.startX;
      if (!mouseDrag.moved && Math.abs(dx) > 4) mouseDrag.moved = true;
      scroller!.scrollLeft = mouseDrag.startScroll - dx;
      const now = performance.now();
      const dt = now - mouseDrag.lastT;
      if (dt >= 4) {
        mouseDrag.vel = 0.65 * clamp(((mouseDrag.lastX - e.clientX) / dt) * 1000, -3600, 3600) + 0.35 * mouseDrag.vel;
        mouseDrag.lastX = e.clientX;
        mouseDrag.lastT = now;
      }
    });

    scroller!.addEventListener('lostpointercapture', endMouseDrag);
    for (const evt of ['pointerup', 'pointercancel', 'blur'] as const) window.addEventListener(evt, endMouseDrag);

    scroller!.addEventListener(
      'wheel',
      (e) => {
        if (Math.abs(e.deltaX) > 0) { stopCoast(); stopSpring(); }
        if (!e.shiftKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
        const dy = e.deltaMode === 1 ? e.deltaY * 40 : e.deltaY;
        if (!dy) return;
        e.preventDefault();
        stopCoast();
        stopSpring();
        clearHover();
        setActiveDateTile(null);
        scroller!.scrollLeft += dy;
      },
      { passive: false },
    );

    prevBtn?.addEventListener('pointerdown', () => pulseArrow(prevBtn));
    nextBtn?.addEventListener('pointerdown', () => pulseArrow(nextBtn));
    prevBtn?.addEventListener('click', (e) => { if (e.detail === 0) pulseArrow(prevBtn); stepBy(-1); });
    nextBtn?.addEventListener('click', (e) => { if (e.detail === 0) pulseArrow(nextBtn); stepBy(1); });

    document.addEventListener('keydown', (e) => {
      if (!isKeyboardInView || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if ((e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') || isArrowControlFocused()) return;
      e.preventDefault();
      stepBy(e.key === 'ArrowRight' ? 1 : -1);
    });

    const ro = new ResizeObserver(scheduleArrowSync);
    ro.observe(scroller!);
    ro.observe(track!);
    track!.addEventListener('transitionend', (e) => {
      if (e.target === track && e.propertyName === 'transform') scheduleArrowSync();
    });

    new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        isVisible = entry.isIntersecting;
        isKeyboardInView = entry.intersectionRatio >= 0.5;
        if (!isVisible) setActiveDateTile(null);
        syncVideos();
      },
      { threshold: [0.05, 0.5], rootMargin: '120px 0px' },
    ).observe(scroller!);

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { stopCoast(); stopSpring(); }
      syncVideos();
    });
    motion.subscribe(() => {
      if (motion.isReduced()) { stopCoast(); stopSpring(); }
      syncVideos();
    });

    requestAnimationFrame(() => {
      syncArrows();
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
          else setupCollage(items, cols);
        })
        .catch(hideScroller);
    },
    { rootMargin: '900px 0px', threshold: 0 },
  );
  bootIO.observe(section);
}
