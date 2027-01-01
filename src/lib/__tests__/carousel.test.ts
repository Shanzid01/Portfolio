import { describe, expect, it } from 'vitest';
import {
  CAROUSEL_SPRING,
  computeSlideVisuals,
  resolveMediaPlaybackActive,
  resolveSwipeTarget,
  stepCarouselSpring,
  type MediaVisibilityInput,
} from '../carousel';

const FOUR_SLIDES = [0, 1000, 2000, 3000] as const;

describe('resolveSwipeTarget', () => {
  it('advances or retreats one slide on a short same-direction flick above velocity or distance threshold', () => {
    const forwardByVelocity = resolveSwipeTarget({
      startIndex: 1,
      totalDx: -20,
      releaseVelPxPerMs: -0.25,
      scrollLeft: 1020,
      cardDestinations: FOUR_SLIDES,
      stepWidth: 1000,
    });
    expect(forwardByVelocity.target).toBe(2);

    const forwardByDistance = resolveSwipeTarget({
      startIndex: 1,
      totalDx: -55,
      releaseVelPxPerMs: 0,
      scrollLeft: 1055,
      cardDestinations: FOUR_SLIDES,
      stepWidth: 1000,
    });
    expect(forwardByDistance.target).toBe(2);

    const backwardByVelocity = resolveSwipeTarget({
      startIndex: 2,
      totalDx: 20,
      releaseVelPxPerMs: 0.25,
      scrollLeft: 1980,
      cardDestinations: FOUR_SLIDES,
      stepWidth: 1000,
    });
    expect(backwardByVelocity.target).toBe(1);

    const backwardByDistance = resolveSwipeTarget({
      startIndex: 2,
      totalDx: 55,
      releaseVelPxPerMs: 0,
      scrollLeft: 1945,
      cardDestinations: FOUR_SLIDES,
      stepWidth: 1000,
    });
    expect(backwardByDistance.target).toBe(1);

    const belowThresholds = resolveSwipeTarget({
      startIndex: 1,
      totalDx: -18,
      releaseVelPxPerMs: -0.05,
      scrollLeft: 1018,
      cardDestinations: FOUR_SLIDES,
      stepWidth: 1000,
    });
    expect(belowThresholds.target).toBe(1);
  });

  it('projects release velocity past slide 1 into slide 2 and clamps outgoing spring velocity', () => {
    const projectedPastOne = resolveSwipeTarget({
      startIndex: 0,
      totalDx: -1200,
      releaseVelPxPerMs: -2.0,
      scrollLeft: 1200,
      cardDestinations: FOUR_SLIDES,
      stepWidth: 1000,
    });
    expect(projectedPastOne.target).toBe(2);
    expect(projectedPastOne.scrollVelPxPerSec).toBe(2000);

    const withoutProjection = resolveSwipeTarget({
      startIndex: 0,
      totalDx: -1200,
      releaseVelPxPerMs: 0,
      scrollLeft: 1200,
      cardDestinations: FOUR_SLIDES,
      stepWidth: 1000,
    });
    expect(withoutProjection.target).toBe(1);

    const extremeFlick = resolveSwipeTarget({
      startIndex: 0,
      totalDx: -120,
      releaseVelPxPerMs: -9.5,
      scrollLeft: 120,
      cardDestinations: FOUR_SLIDES,
      stepWidth: 1000,
    });
    expect(extremeFlick.scrollVelPxPerSec).toBe(CAROUSEL_SPRING.maxVelocity);
    expect(extremeFlick.target).toBe(1);
  });

  it('prevents cancellation flicks from overshooting past startIndex in either direction', () => {
    const cancelledForwardDrag = resolveSwipeTarget({
      startIndex: 1,
      totalDx: -90,
      releaseVelPxPerMs: 0.45,
      scrollLeft: 1090,
      cardDestinations: FOUR_SLIDES,
      stepWidth: 1000,
    });
    expect(cancelledForwardDrag.target).toBe(1);

    const hardCancelledForwardDrag = resolveSwipeTarget({
      startIndex: 1,
      totalDx: -85,
      releaseVelPxPerMs: 3.5,
      scrollLeft: 1085,
      cardDestinations: FOUR_SLIDES,
      stepWidth: 1000,
    });
    expect(hardCancelledForwardDrag.target).toBe(1);

    const cancelledBackwardDrag = resolveSwipeTarget({
      startIndex: 2,
      totalDx: 95,
      releaseVelPxPerMs: -0.5,
      scrollLeft: 1905,
      cardDestinations: FOUR_SLIDES,
      stepWidth: 1000,
    });
    expect(cancelledBackwardDrag.target).toBe(2);

    const hardCancelledBackwardDrag = resolveSwipeTarget({
      startIndex: 2,
      totalDx: 95,
      releaseVelPxPerMs: -3.5,
      scrollLeft: 1905,
      cardDestinations: FOUR_SLIDES,
      stepWidth: 1000,
    });
    expect(hardCancelledBackwardDrag.target).toBe(2);
  });

  it('caps single-drag travel to at most one slide per card step and clamps to rail ends', () => {
    const cappedFastSingleCardDrag = resolveSwipeTarget({
      startIndex: 0,
      totalDx: -300,
      releaseVelPxPerMs: -6.0,
      scrollLeft: 300,
      cardDestinations: [0, 600, 1200, 1800],
      stepWidth: 600,
    });
    expect(cappedFastSingleCardDrag.target).toBe(1);

    const multiCardForwardDrag = resolveSwipeTarget({
      startIndex: 0,
      totalDx: -1650,
      releaseVelPxPerMs: -1.5,
      scrollLeft: 1650,
      cardDestinations: FOUR_SLIDES,
      stepWidth: 1000,
    });
    expect(multiCardForwardDrag.target).toBe(2);

    const multiCardBackwardDrag = resolveSwipeTarget({
      startIndex: 3,
      totalDx: 1650,
      releaseVelPxPerMs: 1.5,
      scrollLeft: 1350,
      cardDestinations: FOUR_SLIDES,
      stepWidth: 1000,
    });
    expect(multiCardBackwardDrag.target).toBe(1);

    const pastStart = resolveSwipeTarget({
      startIndex: 0,
      totalDx: 240,
      releaseVelPxPerMs: 1.5,
      scrollLeft: 0,
      cardDestinations: FOUR_SLIDES,
      stepWidth: 1000,
    });
    expect(pastStart.target).toBe(0);

    const pastEnd = resolveSwipeTarget({
      startIndex: 3,
      totalDx: -240,
      releaseVelPxPerMs: -1.5,
      scrollLeft: 3000,
      cardDestinations: FOUR_SLIDES,
      stepWidth: 1000,
    });
    expect(pastEnd.target).toBe(3);
  });
});

describe('stepCarouselSpring', () => {
  it('converges monotonically forward and backward with zero overshoot from rest', () => {
    let pos = 0;
    let vel = 0;
    const dest = 1000;
    let settled = false;
    let maxPos = pos;

    for (let step = 0; step < 180; step++) {
      const next = stepCarouselSpring(pos, vel, dest, 1 / 60);
      expect(next.pos).toBeGreaterThanOrEqual(pos - 1e-6);
      pos = next.pos;
      vel = next.vel;
      maxPos = Math.max(maxPos, pos);
      if (next.settled) {
        settled = true;
        break;
      }
    }

    expect(settled).toBe(true);
    expect(pos).toBe(dest);
    expect(vel).toBe(0);
    expect(maxPos).toBeLessThanOrEqual(dest);

    let backPos = 1000;
    let backVel = 0;
    const backDest = 0;
    let backSettled = false;
    let minPos = backPos;

    for (let step = 0; step < 180; step++) {
      const next = stepCarouselSpring(backPos, backVel, backDest, 1 / 60);
      expect(next.pos).toBeLessThanOrEqual(backPos + 1e-6);
      backPos = next.pos;
      backVel = next.vel;
      minPos = Math.min(minPos, backPos);
      if (next.settled) {
        backSettled = true;
        break;
      }
    }

    expect(backSettled).toBe(true);
    expect(backPos).toBe(backDest);
    expect(backVel).toBe(0);
    expect(minPos).toBeGreaterThanOrEqual(backDest);
  });

  it('clamps huge tab-stall dt spikes so position never diverges', () => {
    const next = stepCarouselSpring(0, 1200, 1000, 5.0);
    expect(Number.isFinite(next.pos)).toBe(true);
    expect(Number.isFinite(next.vel)).toBe(true);
    expect(next.pos).toBeGreaterThan(0);
    expect(next.pos).toBeLessThan(1000);
  });
});

describe('computeSlideVisuals', () => {
  it('clears filter completely on active center plates and saturates peeking neighbors', () => {
    const active = computeSlideVisuals({
      offset: 0.01,
      scrollNormY: 0,
      isMosaic: false,
      reducedMotion: false,
    });
    expect(active.clearFilter).toBe(true);
    expect(active.focusT).toBe(0);
    expect(active.captionOpacity).toBe(1);

    const peeking = computeSlideVisuals({
      offset: 1,
      scrollNormY: 0,
      isMosaic: false,
      reducedMotion: false,
    });
    expect(peeking.clearFilter).toBe(false);
    expect(peeking.focusT).toBe(1);
    expect(peeking.captionOpacity).toBe(0);
  });

  it('clamps signed horizontal and vertical parallax strictly to media bleed bounds for plates and mosaics', () => {
    const standard = computeSlideVisuals({
      offset: 2.5,
      scrollNormY: 2.5,
      isMosaic: false,
      reducedMotion: false,
    });
    expect(standard.parallaxX).toBe(-9.4);
    expect(standard.parallaxY).toBe(-4.8);
    expect(standard.captionX).toBe(28);

    const mosaic = computeSlideVisuals({
      offset: -2.5,
      scrollNormY: -2.5,
      isMosaic: true,
      reducedMotion: false,
    });
    expect(mosaic.parallaxX).toBe(6.6);
    expect(mosaic.parallaxY).toBe(3.8);
    expect(mosaic.captionX).toBe(-28);

    const mid = computeSlideVisuals({
      offset: 0.42,
      scrollNormY: 0,
      isMosaic: false,
      reducedMotion: false,
    });
    expect(mid.clearFilter).toBe(false);
    expect(mid.focusT).toBeGreaterThan(0.1);
    expect(mid.focusT).toBeLessThan(0.9);
    expect(mid.captionOpacity).toBeGreaterThan(0.1);
    expect(mid.captionOpacity).toBeLessThan(0.9);
    expect(mid.captionX).toBeCloseTo(0.42 * 28, 3);
  });

  it('disables parallax and caption translation under reduced motion while preserving binary focus', () => {
    const active = computeSlideVisuals({
      offset: 0.2,
      scrollNormY: 0.8,
      isMosaic: false,
      reducedMotion: true,
    });
    expect(active.parallaxX).toBe(0);
    expect(active.parallaxY).toBe(0);
    expect(active.captionX).toBe(0);
    expect(active.clearFilter).toBe(true);
    expect(active.focusT).toBe(0);

    const inactive = computeSlideVisuals({
      offset: 0.8,
      scrollNormY: 0.8,
      isMosaic: false,
      reducedMotion: true,
    });
    expect(inactive.parallaxX).toBe(0);
    expect(inactive.parallaxY).toBe(0);
    expect(inactive.clearFilter).toBe(false);
    expect(inactive.focusT).toBe(1);
  });
});

describe('resolveMediaPlaybackActive', () => {
  const phone = { cardHeight: 360, captionExtent: 160, introOffset: 330, viewportHeight: 840, pageTop: 490 };
  const tablet = { cardHeight: 470, captionExtent: 110, introOffset: 370, viewportHeight: 1180, pageTop: 580 };
  const landscape = { cardHeight: 370, captionExtent: 120, introOffset: 370, viewportHeight: 390, pageTop: 580 };

  const at = ({ pageTop, ...layout }: typeof phone, scrollY: number, currentlyPlaying = false): boolean => {
    const input: MediaVisibilityInput = { ...layout, currentlyPlaying, scrollY, cardTop: pageTop - scrollY };
    return resolveMediaPlaybackActive(input);
  };

  it('waits until both the whole card and its caption are on screen', () => {
    expect(at(phone, 0)).toBe(false);
    expect(at(phone, 20)).toBe(false);
    expect(at(phone, 120)).toBe(false);
    expect(at(phone, 180)).toBe(true);
  });

  it('holds off on tall screens while the intro is still fully visible', () => {
    expect(at(tablet, 0)).toBe(false);
    expect(at(tablet, 150)).toBe(false);
    expect(at(tablet, 220)).toBe(true);
  });

  it('starts on very tall screens once the card and caption are centered', () => {
    const portraitMonitor = { ...tablet, viewportHeight: 1400 };
    expect(at(portraitMonitor, 100)).toBe(false);
    expect(at(portraitMonitor, 180)).toBe(true);
  });

  it('keeps playing through small scroll-backs but pauses on return to the top of the page', () => {
    expect(at(phone, 130, true)).toBe(true);
    expect(at(phone, 0, true)).toBe(false);
    expect(at({ ...phone, viewportHeight: 990 }, 0, true)).toBe(false);
  });

  it('pauses once most of the card has scrolled off the top', () => {
    expect(at(phone, 620, true)).toBe(true);
    expect(at(phone, 720, true)).toBe(false);
    expect(at(phone, 720)).toBe(false);
  });

  it('still starts when the card and caption cannot fit on a short screen', () => {
    expect(at(landscape, 400)).toBe(false);
    expect(at(landscape, 570)).toBe(true);
  });
});
