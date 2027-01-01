import { clamp, stepCarouselSpring } from '../lib/carousel';
import {
  buildCollageTimeline,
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

function extractUrlExp(rawUrl: string | undefined): number {
  if (!rawUrl) return 0;
  try {
    const exp = Number(new URL(rawUrl, window.location.origin).searchParams.get('exp'));
    return Number.isSafeInteger(exp) && exp > 0 ? exp : 0;
  } catch {
    return 0;
  }
}

function earliestSignedExp(items: readonly LatelyItem[]): number {
  let minExp = Infinity;
  for (const item of items) {
    for (const exp of [extractUrlExp(item.src), extractUrlExp(item.videoSrc)]) {
      if (exp > 0 && exp < minExp) minExp = exp;
    }
  }
  return Number.isFinite(minExp) ? minExp : 0;
}

interface TileMediaRef {
  img: HTMLImageElement;
  video?: HTMLVideoElement;
}

function createPhotoTile(
  item: LatelyItem,
  delayMs: number,
  isWide: boolean,
  mediaMap: Map<string, TileMediaRef>,
  onMediaError: () => void,
): HTMLElement {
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
  img.addEventListener('error', onMediaError);
  figure.append(img);

  let videoEl: HTMLVideoElement | undefined;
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
    video.addEventListener('playing', () => {
      if (video.classList.contains('is-ready')) return;
      if (typeof video.requestVideoFrameCallback === 'function') {
        video.requestVideoFrameCallback(() => video.classList.add('is-ready'));
      } else {
        requestAnimationFrame(() => video.classList.add('is-ready'));
      }
    });
    video.addEventListener('error', () => {
      video.classList.remove('is-ready');
      onMediaError();
    });
    figure.append(video);
    videoEl = video;
  }

  mediaMap.set(item.id, { img, ...(videoEl ? { video: videoEl } : {}) });

  if (item.date) {
    const caption = document.createElement('figcaption');
    caption.className = 'photo-date';
    caption.textContent = item.date;
    figure.append(caption);
  }
  return figure;
}

function buildColumnEl(
  col: CollageColumn,
  counter: { value: number },
  mediaMap: Map<string, TileMediaRef>,
  onMediaError: () => void,
): HTMLElement {
  const el = document.createElement('div');
  el.className = `collage-col ${col.kind}`;
  const add = (item: LatelyItem, wide: boolean) => {
    el.append(createPhotoTile(item, Math.min(counter.value++, 10) * 32, wide, mediaMap, onMediaError));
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

function createTimeline(start: string, end: string) {
  const el = document.createElement('div');
  el.className = 'collage-timeline';
  el.setAttribute('aria-hidden', 'true');
  const current = document.createElement('span');
  current.className = 'timeline-now';
  current.textContent = start;
  const rail = document.createElement('span');
  rail.className = 'timeline-rail';
  const thumb = document.createElement('span');
  thumb.className = 'timeline-thumb';
  rail.append(thumb);
  const last = document.createElement('span');
  last.className = 'timeline-end';
  last.textContent = end;
  el.append(current, last, rail);
  return { el, current, last, rail, thumb };
}

export function mountLatelyCollage(motion: MotionController): void {
  const section = document.getElementById('latelySection');
  const stage = document.getElementById('collageStage');
  const prevBtn = document.getElementById('collagePrev') as HTMLButtonElement | null;
  const nextBtn = document.getElementById('collageNext') as HTMLButtonElement | null;
  const scroller = document.getElementById('collageScroller');
  const track = document.getElementById('collageTrack');
  const colophon = document.getElementById('collageColophon');
  if (!section || !stage || !scroller || !track || !prevBtn || !nextBtn) return;

  const hideScroller = () => {
    stage.hidden = true;
    if (colophon) colophon.hidden = true;
    section.classList.add('is-empty');
  };

  function setupCollage(items: readonly LatelyItem[], columns: readonly CollageColumn[]): void {
    stage!.hidden = false;
    const renderColophon = (withRange: boolean) => {
      if (!colophon) return;
      const text = formatLatelyColophon(items, withRange);
      const suffix = ' \u00b7 From iCloud';
      if (text.endsWith(suffix)) {
        const tail = document.createElement('span');
        tail.className = 'link-nowrap';
        tail.textContent = suffix.trimStart();
        colophon.replaceChildren(`${text.slice(0, -suffix.length)} `, tail);
      } else {
        colophon.textContent = text;
      }
      colophon.hidden = !text;
    };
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
    let signedExp = earliestSignedExp(items);
    let refreshInFlight = false;
    let lastRefreshAt = 0;

    const mediaMap = new Map<string, TileMediaRef>();
    const refreshSignedUrls = () => {
      const now = Date.now();
      if (refreshInFlight || now - lastRefreshAt < 15_000) return;
      refreshInFlight = true;
      lastRefreshAt = now;
      fetch('/api/lately', { cache: 'no-cache' })
        .then((r) => (r.ok ? r.json() : null))
        .then((payload) => {
          const fresh = parseLatelyPayload(payload);
          if (!fresh.length) return;
          signedExp = earliestSignedExp(fresh);
          for (const item of fresh) {
            const ref = mediaMap.get(item.id);
            if (!ref) continue;
            if (ref.img.getAttribute('src') !== item.src && (!ref.img.complete || ref.img.naturalWidth === 0)) {
              ref.img.src = item.src;
            }
            if (ref.video && item.videoSrc && ref.video.getAttribute('src') !== item.videoSrc) {
              const wasVisible = visibleVideos.has(ref.video);
              ref.video.classList.remove('is-ready');
              ref.video.src = item.videoSrc;
              if (wasVisible && canPlayVideos()) startVideo(ref.video);
            }
          }
        })
        .catch(() => {})
        .finally(() => {
          refreshInFlight = false;
        });
    };

    const counter = { value: 0 };
    const columnEls = columns.map((col) => buildColumnEl(col, counter, mediaMap, refreshSignedUrls));
    track!.replaceChildren(...columnEls);

    const timeline = buildCollageTimeline(columns);
    const timelineEl = timeline ? createTimeline(timeline.stops[0]!, timeline.end) : null;
    if (timelineEl) stage!.prepend(timelineEl.el);
    renderColophon(!timelineEl);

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
        return;
      }
      springRaf = requestAnimationFrame(springFrame);
    };

    const touchFirst = window.matchMedia('(pointer: coarse)');
    let nativeTarget: number | null = null;
    let nativeTimer = 0;
    let stops: number[] = [];
    let trackSpan = 0, railWidth = 0, thumbWidth = 0, labelWidth = 0, endWidth = 0, thumbX = 0, labelX = 0, shownLabel = '';

    const maxScrollLeft = () => Math.max(0, scroller!.scrollWidth - scroller!.clientWidth);
    const clearNativeTarget = () => {
      nativeTarget = null;
      window.clearTimeout(nativeTimer);
    };

    const setNavEnabled = (btn: HTMLButtonElement, enabled: boolean) => {
      if ((btn.getAttribute('aria-disabled') === 'false') === enabled) return;
      if (!enabled && document.activeElement === btn) scroller!.focus({ preventScroll: true });
      btn.setAttribute('aria-disabled', String(!enabled));
      btn.tabIndex = enabled ? 0 : -1;
    };

    const syncTimeline = (maxScroll: number) => {
      if (!timeline || !timelineEl || !railWidth) return;
      const progress = maxScroll > 2 ? clamp(scroller!.scrollLeft / maxScroll, 0, 1) : 0;
      const probe = progress * maxScroll + Math.max(0, trackSpan - maxScroll) * progress ** 3 + 24;
      let idx = 0;
      while (idx + 1 < stops.length && stops[idx + 1]! <= probe + 1) idx++;
      const label = progress > 0.99 ? timeline.end : timeline.stops[idx]!;
      if (label !== shownLabel) {
        shownLabel = label;
        timelineEl.current.textContent = label;
        labelWidth = timelineEl.current.offsetWidth;
      }
      thumbX = progress * (railWidth - thumbWidth);
      labelX = Math.min(thumbX, Math.max(0, railWidth - labelWidth));
      const gap = railWidth - endWidth - (labelX + labelWidth);
      timelineEl.thumb.style.transform = `translate3d(${thumbX.toFixed(1)}px, 0, 0)`;
      timelineEl.current.style.transform = `translate3d(${labelX.toFixed(1)}px, 0, 0)`;
      timelineEl.last.style.opacity = clamp((gap - 12) / 36, 0, 1).toFixed(2);
    };

    let swipe: { from: number; touching: boolean; learned: boolean } | null = null;
    let swipeSettleTimer = 0, navRetired = false;

    const syncNav = () => {
      const maxScroll = maxScrollLeft();
      syncTimeline(maxScroll);
      const pos = scroller!.scrollLeft;
      const canNav = maxScroll > 2 && !navRetired;
      setNavEnabled(prevBtn!, canNav && pos > 2);
      setNavEnabled(nextBtn!, canNav && pos < maxScroll - 2);
    };

    const endSwipe = () => {
      window.clearTimeout(swipeSettleTimer);
      if (swipe?.learned) {
        navRetired = true;
        stage!.classList.add('is-nav-retired');
        syncNav();
      }
      swipe = null;
    };

    const trackSwipe = () => {
      if (!swipe) return;
      const maxScroll = maxScrollLeft();
      const travel = Math.abs(clamp(scroller!.scrollLeft, 0, maxScroll) - swipe.from);
      if (travel >= Math.min(120, scroller!.clientWidth * 0.3, maxScroll * 0.6)) swipe.learned = true;
      if (swipe.touching) return;
      window.clearTimeout(swipeSettleTimer);
      swipeSettleTimer = window.setTimeout(endSwipe, 250);
    };

    const measureStops = () => {
      const origin = columnEls[0]?.getBoundingClientRect().left ?? 0;
      stops = columnEls.map((el) => el.getBoundingClientRect().left - origin);
      trackSpan = stops[stops.length - 1] ?? 0;
      if (timelineEl) {
        const scrollable = maxScrollLeft() > 2;
        if (timelineEl.el.hidden === scrollable) {
          timelineEl.el.hidden = !scrollable;
          renderColophon(!scrollable);
        }
        railWidth = timelineEl.rail.clientWidth;
        thumbWidth = clamp((railWidth * scroller!.clientWidth) / Math.max(1, scroller!.scrollWidth), 24, Math.max(24, railWidth));
        timelineEl.thumb.style.width = `${thumbWidth.toFixed(1)}px`;
        labelWidth = timelineEl.current.offsetWidth;
        endWidth = timelineEl.last.offsetWidth;
      }
      syncNav();
    };

    const stepTarget = (base: number, dir: -1 | 1, maxScroll: number) => {
      const reach = Math.max(220, scroller!.clientWidth * 0.8);
      const limit = base + dir * reach;
      if (dir > 0 && limit >= maxScroll - reach * 0.25) return maxScroll;
      if (dir < 0 && limit <= reach * 0.25) return 0;
      let snapped = limit, best = Infinity;
      for (const x of stops) {
        const travel = (x - base) * dir, miss = Math.abs(travel - reach);
        if (travel > reach * 0.4 && travel < scroller!.clientWidth && miss < best) { best = miss; snapped = x; }
      }
      return clamp(snapped, 0, maxScroll);
    };

    const stepBy = (dir: -1 | 1) => {
      endSwipe();
      stopCoast();
      clearHover();
      setActiveDateTile(null);
      const maxScroll = maxScrollLeft();
      if (maxScroll <= 2) return;
      const base = springTarget ?? nativeTarget ?? scroller!.scrollLeft;
      const target = stepTarget(base, dir, maxScroll);
      if (motion.isReduced()) {
        stopSpring();
        scroller!.scrollLeft = target;
        return;
      }
      if (touchFirst.matches) {
        clearNativeTarget();
        nativeTarget = target;
        nativeTimer = window.setTimeout(clearNativeTarget, 1200);
        scroller!.scrollTo({ left: target, behavior: 'smooth' });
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

    const coastFrame = (now: number) => {
      coastRaf = 0;
      if (mouseDrag || document.hidden || Math.abs(coastVel) <= 8) {
        stopCoast();
        return;
      }
      if (!coastLastNow) {
        coastLastNow = now;
        coastRaf = requestAnimationFrame(coastFrame);
        return;
      }
      const dt = Math.min((now - coastLastNow) / 1000, 0.05);
      coastLastNow = now;
      const maxScroll = Math.max(0, scroller!.scrollWidth - scroller!.clientWidth);
      coastPos = clamp(coastPos + coastVel * dt, 0, maxScroll);
      scroller!.scrollLeft = coastPos;
      if (maxScroll <= 0 || (coastPos <= 0 && coastVel < 0) || (coastPos >= maxScroll && coastVel > 0)) {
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

    let navIdleTimer = 0, navIntroduced = false;
    const wakeNav = (holdMs = 2000) => {
      if (!navIdleTimer) stage!.classList.add('is-nav-awake');
      window.clearTimeout(navIdleTimer);
      navIdleTimer = window.setTimeout(() => {
        navIdleTimer = 0;
        stage!.classList.remove('is-nav-awake');
      }, holdMs);
    };
    let lastMouseX = -1, lastMouseY = -1;
    stage!.addEventListener('pointermove', (e) => {
      if (e.pointerType !== 'mouse' || (e.clientX === lastMouseX && e.clientY === lastMouseY)) return;
      lastMouseX = e.clientX;
      lastMouseY = e.clientY;
      wakeNav();
    }, { passive: true });

    scroller!.addEventListener(
      'scroll',
      () => {
        if (activeDateTile && Math.abs(scroller!.scrollLeft - activeDateScrollLeft) > 8) setActiveDateTile(null);
        if (nativeTarget !== null && Math.abs(scroller!.scrollLeft - nativeTarget) < 2) clearNativeTarget();
        trackSwipe();
        syncNav();
        if (!navRetired) wakeNav();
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

    scroller!.addEventListener('touchstart', (e) => {
      stopCoast(); stopSpring(); clearNativeTarget();
      if (!touchFirst.matches || navRetired) return;
      window.clearTimeout(swipeSettleTimer);
      if (e.touches.length > 1) { endSwipe(); return; }
      swipe = { from: clamp(scroller!.scrollLeft, 0, maxScrollLeft()), touching: true, learned: swipe?.learned ?? false };
    }, { passive: true });
    const releaseSwipe = (e: TouchEvent) => {
      if (!swipe || e.touches.length) return;
      swipe.touching = false;
      trackSwipe();
    };
    scroller!.addEventListener('touchend', releaseSwipe, { passive: true });
    scroller!.addEventListener('touchcancel', releaseSwipe, { passive: true });

    for (const [btn, dir] of [[prevBtn!, -1], [nextBtn!, 1]] as const) {
      btn.addEventListener('click', () => {
        if (btn.getAttribute('aria-disabled') !== 'true') stepBy(dir);
      });
    }
    if (timelineEl) {
      let scrub: { id: number; x: number; y: number; grab: number; from: number; active: boolean } | null = null;
      const railX = (clientX: number) => clientX - timelineEl.rail.getBoundingClientRect().left;
      const scrubTo = (clientX: number) => {
        if (!scrub) return;
        scroller!.scrollLeft = clamp((railX(clientX) - scrub.grab) / Math.max(1, railWidth - thumbWidth), 0, 1) * maxScrollLeft();
      };
      const beginScrub = (clientX: number) => {
        if (!scrub) return;
        scrub.active = true;
        endSwipe(); stopCoast(); stopSpring(); clearNativeTarget(); clearHover(); setActiveDateTile(null);
        timelineEl.el.classList.add('is-scrubbing');
        scrubTo(clientX);
      };
      timelineEl.el.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || scrub) return;
        const x = railX(e.clientX);
        const onHandle = x >= Math.min(thumbX, labelX) - 8 && x <= Math.max(thumbX + thumbWidth, labelX + labelWidth) + 8;
        scrub = { id: e.pointerId, x: e.clientX, y: e.clientY, grab: onHandle ? x - thumbX : thumbWidth / 2, from: scroller!.scrollLeft, active: false };
        timelineEl.el.setPointerCapture(e.pointerId);
        if (e.pointerType === 'mouse') beginScrub(e.clientX);
      });
      timelineEl.el.addEventListener('pointermove', (e) => {
        if (e.pointerId !== scrub?.id) return;
        if (scrub.active) { scrubTo(e.clientX); return; }
        const dx = Math.abs(e.clientX - scrub.x), dy = Math.abs(e.clientY - scrub.y);
        if (Math.hypot(dx, dy) < 10) return;
        if (dx > dy * 1.5) beginScrub(e.clientX);
        else scrub = null;
      });
      const endScrub = (e: PointerEvent) => {
        if (e.pointerId !== scrub?.id) return;
        if (!scrub.active && e.type === 'pointerup') beginScrub(e.clientX);
        if (scrub.active && e.type === 'pointercancel') scroller!.scrollLeft = scrub.from;
        scrub = null;
        timelineEl.el.classList.remove('is-scrubbing');
      };
      for (const evt of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) timelineEl.el.addEventListener(evt, endScrub);
      document.fonts?.ready.then(measureStops);
    }

    const layoutObserver = new ResizeObserver(measureStops);
    layoutObserver.observe(track!);
    layoutObserver.observe(scroller!);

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

    document.addEventListener('keydown', (e) => {
      if ((!isKeyboardInView && !stage!.contains(document.activeElement)) || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if ((e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') || isArrowControlFocused()) return;
      e.preventDefault();
      stepBy(e.key === 'ArrowRight' ? 1 : -1);
    });

    new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        isVisible = entry.isIntersecting;
        isKeyboardInView = entry.intersectionRatio >= 0.5;
        if (isKeyboardInView && !navIntroduced) {
          navIntroduced = true;
          wakeNav(3000);
        }
        if (!isVisible) {
          setActiveDateTile(null);
          const focused = document.activeElement;
          if (focused === prevBtn || focused === nextBtn || (focused === scroller && !scroller!.matches(':focus-visible'))) (focused as HTMLElement).blur();
        }
        syncVideos();
      },
      { threshold: [0.05, 0.5], rootMargin: '120px 0px' },
    ).observe(scroller!);

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        stopCoast();
        stopSpring();
      } else if (signedExp > 0 && Date.now() / 1000 >= signedExp - 300) {
        refreshSignedUrls();
      }
      syncVideos();
    });
    motion.subscribe(() => {
      if (motion.isReduced()) { stopCoast(); stopSpring(); }
      syncVideos();
    });

    requestAnimationFrame(() => {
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
