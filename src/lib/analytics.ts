import { scheduleIdle } from './dom';
import { isConstrainedNetwork } from './motion';

const CLARITY_PROJECT_ID = '100c20szh7d';
const PROD_HOSTS = new Set(['shanzid.com', 'www.shanzid.com']);

type ClarityFn = ((...args: unknown[]) => void) & { q?: unknown[] };

interface ClarityWindow extends Window {
  clarity?: ClarityFn;
}

export function mountAnalytics(lowPower: boolean): void {
  if (!import.meta.env.PROD || !PROD_HOSTS.has(window.location.hostname)) return;
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean };
  if (lowPower || navigator.doNotTrack === '1' || nav.globalPrivacyControl || isConstrainedNetwork()) return;

  const start = () => {
    const win = window as ClarityWindow;
    const clarity: ClarityFn =
      win.clarity ??
      function clarityQueue() {
        (clarity.q = clarity.q ?? []).push(arguments);
      };
    win.clarity = clarity;
    const script = document.createElement('script');
    script.async = true;
    script.src = `https://www.clarity.ms/tag/${CLARITY_PROJECT_ID}`;
    document.head.append(script);
  };

  const schedule = () => scheduleIdle(start, 2000, 400);
  if (document.readyState === 'complete') schedule();
  else window.addEventListener('load', schedule, { once: true });
}
