export type MotionListener = (reduced: boolean) => void;

export interface MotionController {
  isReduced(): boolean;
  subscribe(listener: MotionListener): () => void;
}

interface NetworkInformationLike {
  saveData?: boolean;
  effectiveType?: string;
}

export function isConstrainedNetwork(): boolean {
  const conn = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
  return Boolean(conn?.saveData || conn?.effectiveType === '2g' || conn?.effectiveType === 'slow-2g');
}

export function createMotionController(): MotionController {
  const media = window.matchMedia('(prefers-reduced-motion: reduce)');
  const listeners = new Set<MotionListener>();
  let reduced = media.matches;

  media.addEventListener('change', (event) => {
    if (event.matches === reduced) return;
    reduced = event.matches;
    for (const listener of listeners) listener(reduced);
  });

  return {
    isReduced: () => reduced,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export function setupPageReveals(motion: MotionController): void {
  const revealNodes = Array.from(document.querySelectorAll<HTMLElement>('.reveal'));
  const captionBar = document.getElementById('captionBar');
  const workFootnote = document.getElementById('workFootnote');

  const showAll = () => {
    for (const el of revealNodes) el.classList.add('in-view');
    captionBar?.classList.add('in-view');
    workFootnote?.classList.add('in-view');
  };

  if (motion.isReduced()) {
    showAll();
    return;
  }

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add('in-view');
        if (entry.target === captionBar) workFootnote?.classList.add('in-view');
        observer.unobserve(entry.target);
      }
    },
    { threshold: 0.05 },
  );

  for (const el of revealNodes) observer.observe(el);
  if (captionBar) observer.observe(captionBar);

  motion.subscribe((reduced) => {
    if (!reduced) return;
    showAll();
    observer.disconnect();
  });
}
