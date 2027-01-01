export const CAROUSEL_SPRING = {
  stiffness: 180,
  damping: 26.8,
  maxVelocity: 3600,
  positionEpsilon: 0.6,
  velocityEpsilon: 8,
} as const;

export interface SpringStepResult { pos: number; vel: number; settled: boolean; }

export interface SwipeTargetInput {
  startIndex: number;
  totalDx: number;
  releaseVelPxPerMs: number;
  scrollLeft: number;
  cardDestinations: readonly number[];
  stepWidth: number;
}

export interface SwipeTargetResult { target: number; scrollVelPxPerSec: number; }

export interface SlideVisualsInput {
  offset: number;
  scrollNormY: number;
  isMosaic: boolean;
  reducedMotion: boolean;
}

export interface SlideVisuals {
  focusT: number;
  clearFilter: boolean;
  parallaxX: number;
  parallaxY: number;
  captionOpacity: number;
  captionX: number;
}

export interface MediaVisibilityInput {
  currentlyPlaying: boolean;
  cardTop: number;
  cardHeight: number;
  captionExtent: number;
  introOffset: number;
  scrollY: number;
  viewportHeight: number;
}

const MEDIA_EDGE_TOLERANCE = 4;
const MEDIA_MAX_FILL = 0.94;
const MEDIA_MIN_VISIBLE_RATIO = 0.85;
const MEDIA_PAUSE_RATIO = 0.5;
const MEDIA_RETURN_SLACK = 0.12;

export const clamp = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, value));

export function smoothstep(edge0: number, edge1: number, value: number): number {
  if (edge0 === edge1) return value < edge0 ? 0 : 1;
  const t = clamp((value - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function resolveMediaStartTop(input: MediaVisibilityInput): number {
  const { cardHeight, captionExtent, introOffset, viewportHeight } = input;
  const blockHeight = cardHeight + captionExtent;
  const fullyVisibleTop = viewportHeight - Math.min(blockHeight, viewportHeight * MEDIA_MAX_FILL);
  const centeredTop = (viewportHeight - blockHeight) / 2;
  return Math.min(fullyVisibleTop, Math.max(centeredTop, introOffset));
}

export function resolveMediaPlaybackActive(input: MediaVisibilityInput): boolean {
  const { currentlyPlaying, cardTop, cardHeight, scrollY, viewportHeight } = input;
  if (cardHeight <= 0 || viewportHeight <= 0) return false;
  const visibleHeight = Math.min(cardTop + cardHeight, viewportHeight) - Math.max(cardTop, 0);
  const visibleRatio = visibleHeight / Math.min(cardHeight, viewportHeight);
  const startTop = resolveMediaStartTop(input);

  if (!currentlyPlaying) return cardTop <= startTop + MEDIA_EDGE_TOLERANCE && visibleRatio >= MEDIA_MIN_VISIBLE_RATIO;

  const roomAbove = cardTop + scrollY - startTop;
  const slack = clamp(roomAbove / 2, MEDIA_EDGE_TOLERANCE, Math.max(MEDIA_EDGE_TOLERANCE, viewportHeight * MEDIA_RETURN_SLACK));
  return cardTop <= startTop + slack && visibleRatio >= MEDIA_PAUSE_RATIO;
}

export function stepCarouselSpring(pos: number, vel: number, dest: number, dtSeconds: number): SpringStepResult {
  const dt = clamp(dtSeconds, 0.001, 0.032);
  const clampedVel = clamp(vel, -CAROUSEL_SPRING.maxVelocity, CAROUSEL_SPRING.maxVelocity);
  const accel = -CAROUSEL_SPRING.stiffness * (pos - dest) - CAROUSEL_SPRING.damping * clampedVel;
  const nextVel = clampedVel + accel * dt;
  const nextPos = pos + nextVel * dt;
  const settled =
    Math.abs(dest - nextPos) < CAROUSEL_SPRING.positionEpsilon &&
    Math.abs(nextVel) < CAROUSEL_SPRING.velocityEpsilon;
  return settled ? { pos: dest, vel: 0, settled: true } : { pos: nextPos, vel: nextVel, settled: false };
}

export function resolveSwipeTarget(input: SwipeTargetInput): SwipeTargetResult {
  const count = input.cardDestinations.length;
  const scrollVelPxPerSec = clamp(-input.releaseVelPxPerMs * 1000, -CAROUSEL_SPRING.maxVelocity, CAROUSEL_SPRING.maxVelocity);
  if (count <= 1) return { target: 0, scrollVelPxPerSec };

  const startIndex = clamp(Math.round(input.startIndex), 0, count - 1);
  const stepWidth = Math.max(1, input.stepWidth);
  const projectedScroll = input.scrollLeft + scrollVelPxPerSec * 0.22;

  let target = startIndex;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < count; i++) {
    const dist = Math.abs((input.cardDestinations[i] ?? 0) - projectedScroll);
    if (dist < bestDist) { bestDist = dist; target = i; }
  }

  const isCancellationFlick =
    Math.abs(input.totalDx) > 12 &&
    Math.abs(input.releaseVelPxPerMs) > 0.08 &&
    Math.sign(input.totalDx) !== Math.sign(input.releaseVelPxPerMs);

  if (isCancellationFlick) {
    target = input.totalDx < 0 ? Math.max(startIndex, target) : Math.min(startIndex, target);
  } else {
    const minDx = Math.min(44, stepWidth * 0.08);
    if (target === startIndex && (Math.abs(input.releaseVelPxPerMs) > 0.16 || Math.abs(input.totalDx) > minDx)) {
      const dir = Math.abs(input.releaseVelPxPerMs) > 0.08
        ? (input.releaseVelPxPerMs < 0 ? 1 : -1)
        : (input.totalDx < 0 ? 1 : -1);
      target = startIndex + dir;
    }
  }

  const maxStep = Math.max(1, Math.ceil(Math.abs(input.totalDx) / stepWidth));
  target = clamp(clamp(target, startIndex - maxStep, startIndex + maxStep), 0, count - 1);
  return { target, scrollVelPxPerSec };
}

export function computeSlideVisuals(input: SlideVisualsInput): SlideVisuals {
  const absOffset = Math.abs(input.offset);
  const normOffset = absOffset < 0.025 ? 0 : absOffset;
  const captionOpacity = Math.max(0, 1 - normOffset * 1.9);

  if (input.reducedMotion) {
    const focusT = absOffset < 0.5 ? 0 : 1;
    return { focusT, clearFilter: focusT < 0.005, parallaxX: 0, parallaxY: 0, captionOpacity, captionX: 0 };
  }

  const focusT = smoothstep(0.06, 0.78, absOffset);
  const maxPct = input.isMosaic ? 6.6 : 9.4;
  const gain = input.isMosaic ? 8.8 : 12.8;
  const maxY = input.isMosaic ? 3.8 : 4.8;

  return {
    focusT,
    clearFilter: focusT < 0.005,
    parallaxX: clamp(-input.offset * gain, -maxPct, maxPct),
    parallaxY: -clamp(input.scrollNormY, -1, 1) * maxY,
    captionOpacity,
    captionX: clamp(input.offset, -1, 1) * 28,
  };
}
