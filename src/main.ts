import { mountAnalytics } from './lib/analytics';
import { createLiveAnnouncer } from './lib/dom';
import { createMotionController, setupPageReveals } from './lib/motion';
import { mountCopyEmailButtons } from './sections/copy-email';
import { mountKindWords } from './sections/kind-words';
import { mountLatelyCollage } from './sections/lately-collage';
import { mountWorkGallery } from './sections/work-gallery';

const cores = navigator.hardwareConcurrency || 0;
const deviceMem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory || 0;
const lowPower = (cores > 0 && cores <= 2) || (deviceMem > 0 && deviceMem <= 2);
if (lowPower) document.documentElement.classList.add('low-power');

const motion = createMotionController();
const announce = createLiveAnnouncer(document.getElementById('liveAnnouncer'));

if (!document.documentElement.classList.contains('fonts-ready')) {
  const markFontsReady = () => document.documentElement.classList.add('fonts-ready');
  const fallbackTimer = window.setTimeout(markFontsReady, 350);
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => {
      window.clearTimeout(fallbackTimer);
      markFontsReady();
    }, markFontsReady);
  } else {
    window.clearTimeout(fallbackTimer);
    markFontsReady();
  }
}

mountCopyEmailButtons(announce);
mountWorkGallery(motion, announce);
mountKindWords(motion, announce);
mountLatelyCollage(motion);
setupPageReveals(motion);
mountAnalytics(lowPower);
