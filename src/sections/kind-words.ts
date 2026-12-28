import type { LiveAnnouncer } from '../lib/dom';
import type { MotionController } from '../lib/motion';

const REF_LEAD_MS = 560;
const REF_DURATION_MS = 7000;
const REF_FADE_MS = 240;
const REF_TOTAL_MS = REF_LEAD_MS + REF_DURATION_MS + REF_FADE_MS;
const QUOTE_WORD_STEP_MS = 18;
const QUOTE_WORD_CAP_MS = 360;
const QUOTE_EXIT_MS = 160;

export function mountKindWords(motion: MotionController, announce: LiveAnnouncer): void {
  const refsInner = document.getElementById('refsInner');
  const quoteViewport = document.getElementById('quoteViewport');
  const quoteEl = document.getElementById('refQuote');
  const dividerFill = document.getElementById('refDividerFill');
  const switcherEl = document.getElementById('refSwitcher');
  if (!refsInner || !quoteViewport || !quoteEl || !dividerFill || !switcherEl) return;

  const sizers = Array.from(quoteViewport.querySelectorAll<HTMLElement>('.quote-sizer'));
  const tabButtons = Array.from(switcherEl.querySelectorAll<HTMLButtonElement>('.ref-person'));
  const quotes = sizers.map((el) => el.textContent?.trim() ?? '');
  const names = tabButtons.map((btn) => btn.querySelector('.ref-name')?.textContent?.trim() ?? '');
  if (!quotes.length || quotes.length !== tabButtons.length) return;

  let activeIdx = 0;
  let wordNodes: HTMLSpanElement[] = [];
  let hasEntered = false, hasUserSwitched = false, isVisible = false, isHovered = false, isFocused = false;
  let swapTimer = 0, swapRaf1 = 0, swapRaf2 = 0, elapsedMs = 0, lastTick = 0, timerRaf = 0;

  function renderTimer(ms: number): void {
    if (motion.isReduced() || quotes.length <= 1) {
      dividerFill!.style.transform = 'scaleX(0)';
      dividerFill!.style.opacity = '0';
      return;
    }
    if (ms < REF_LEAD_MS) {
      dividerFill!.style.transform = 'scaleX(0)';
      dividerFill!.style.opacity = '0.85';
      return;
    }
    const growEnd = REF_LEAD_MS + REF_DURATION_MS;
    if (ms <= growEnd) {
      const p = Math.min(1, Math.max(0, (ms - REF_LEAD_MS) / REF_DURATION_MS));
      dividerFill!.style.transform = `scaleX(${p.toFixed(4)})`;
      dividerFill!.style.opacity = '0.85';
      return;
    }
    dividerFill!.style.transform = 'scaleX(1)';
    dividerFill!.style.opacity = (0.85 * Math.max(0, 1 - (ms - growEnd) / REF_FADE_MS)).toFixed(3);
  }

  const canRunTimer = () =>
    quotes.length > 1 && !motion.isReduced() && hasEntered && isVisible && !isHovered && !isFocused && !document.hidden;

  function tickTimer(now: number): void {
    timerRaf = 0;
    if (!canRunTimer()) { lastTick = 0; return; }
    if (!lastTick) lastTick = now;
    elapsedMs += Math.min(now - lastTick, 80);
    lastTick = now;
    if (elapsedMs >= REF_TOTAL_MS) {
      renderTimer(REF_TOTAL_MS);
      selectRef(activeIdx + 1);
      return;
    }
    renderTimer(elapsedMs);
    timerRaf = requestAnimationFrame(tickTimer);
  }

  function syncTimer(): void {
    if (canRunTimer()) {
      if (!timerRaf) { lastTick = 0; timerRaf = requestAnimationFrame(tickTimer); }
      return;
    }
    if (timerRaf) { cancelAnimationFrame(timerRaf); timerRaf = 0; lastTick = 0; }
  }

  function resetTimer(): void {
    elapsedMs = 0; lastTick = 0; renderTimer(0);
  }

  function renderQuoteWords(text: string, immediate: boolean): void {
    const frag = document.createDocumentFragment();
    const words = text.split(' ');
    wordNodes = [];
    words.forEach((word, idx) => {
      const span = document.createElement('span');
      if (immediate || motion.isReduced()) {
        span.className = 'q-word lit';
      } else {
        span.className = 'q-word';
        span.style.transitionDelay = `${Math.min(idx * QUOTE_WORD_STEP_MS, QUOTE_WORD_CAP_MS)}ms`;
      }
      span.textContent = word;
      frag.append(span);
      wordNodes.push(span);
      if (idx < words.length - 1) frag.append(document.createTextNode(' '));
    });
    quoteEl!.replaceChildren(frag);
  }

  function cancelPendingSwap(): void {
    window.clearTimeout(swapTimer); swapTimer = 0;
    if (swapRaf1) { cancelAnimationFrame(swapRaf1); swapRaf1 = 0; }
    if (swapRaf2) { cancelAnimationFrame(swapRaf2); swapRaf2 = 0; }
  }

  function selectRef(index: number, options: { manual?: boolean } = {}): void {
    const next = ((index % quotes.length) + quotes.length) % quotes.length;
    if (next === activeIdx) {
      if (options.manual && !motion.isReduced()) { resetTimer(); syncTimer(); }
      return;
    }
    activeIdx = next;
    hasUserSwitched = true;

    tabButtons.forEach((btn, idx) => {
      const selected = idx === activeIdx;
      btn.setAttribute('aria-selected', selected ? 'true' : 'false');
      btn.tabIndex = selected ? 0 : -1;
    });
    quoteViewport!.setAttribute('aria-labelledby', `refTab-${activeIdx}`);
    if (options.manual) announce(`Quote by ${names[activeIdx]}`);

    cancelPendingSwap();
    resetTimer();

    if (motion.isReduced()) {
      quoteEl!.classList.remove('is-exiting');
      renderQuoteWords(quotes[activeIdx]!, true);
      return;
    }

    quoteEl!.classList.add('is-exiting');
    swapTimer = window.setTimeout(() => {
      swapTimer = 0;
      renderQuoteWords(quotes[activeIdx]!, false);
      quoteEl!.classList.remove('is-exiting');
      swapRaf1 = requestAnimationFrame(() => {
        swapRaf1 = 0;
        swapRaf2 = requestAnimationFrame(() => {
          swapRaf2 = 0;
          for (const word of wordNodes) word.classList.add('lit');
        });
      });
    }, QUOTE_EXIT_MS);

    syncTimer();
  }

  const hoverPill = document.createElement('span');
  hoverPill.className = 'ref-hover-pill';
  hoverPill.setAttribute('aria-hidden', 'true');
  switcherEl.prepend(hoverPill);

  let isPillVisible = false;
  const movePill = (btn: HTMLButtonElement) => {
    hoverPill.style.width = `${btn.offsetWidth}px`;
    hoverPill.style.height = `${btn.offsetHeight}px`;
    hoverPill.style.transform = `translate3d(${btn.offsetLeft}px, ${btn.offsetTop}px, 0)`;
  };
  const hidePill = () => {
    if (!isPillVisible) return;
    isPillVisible = false;
    hoverPill.classList.remove('is-visible', 'is-gliding');
  };

  tabButtons.forEach((btn, idx) => {
    btn.addEventListener('click', () => selectRef(idx, { manual: true }));
    btn.addEventListener('pointerenter', (e) => {
      if (e.pointerType !== 'mouse') return;
      if (!isPillVisible) {
        hoverPill.classList.remove('is-gliding');
        movePill(btn);
        void hoverPill.offsetWidth;
        isPillVisible = true;
        hoverPill.classList.add('is-visible', 'is-gliding');
        return;
      }
      movePill(btn);
    });
  });
  switcherEl.addEventListener('pointerleave', hidePill);
  window.addEventListener('resize', hidePill, { passive: true });

  switcherEl.addEventListener('keydown', (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    let target: number | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') target = (activeIdx + 1) % quotes.length;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') target = (activeIdx - 1 + quotes.length) % quotes.length;
    else if (event.key === 'Home') target = 0;
    else if (event.key === 'End') target = quotes.length - 1;
    if (target === null) return;
    event.preventDefault();
    event.stopPropagation();
    selectRef(target, { manual: true });
    tabButtons[target]?.focus();
  });

  refsInner.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') { isHovered = true; syncTimer(); } });
  refsInner.addEventListener('pointerleave', () => { isHovered = false; syncTimer(); });
  refsInner.addEventListener('focusin', (e) => {
    isFocused = e.target instanceof Element && e.target.matches(':focus-visible');
    syncTimer();
  });
  refsInner.addEventListener('focusout', (e) => {
    if (!(e.relatedTarget instanceof Node) || !refsInner.contains(e.relatedTarget)) { isFocused = false; syncTimer(); }
  });

  let touchActive = false, touchStartX = 0, touchStartY = 0;
  refsInner.addEventListener('touchstart', (e) => {
    touchActive = e.touches.length === 1;
    if (touchActive) { touchStartX = e.touches[0]!.clientX; touchStartY = e.touches[0]!.clientY; }
  }, { passive: true });
  refsInner.addEventListener('touchend', (e) => {
    if (!touchActive || !e.changedTouches.length) return;
    touchActive = false;
    const dx = e.changedTouches[0]!.clientX - touchStartX;
    const dy = e.changedTouches[0]!.clientY - touchStartY;
    if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      selectRef(dx < 0 ? activeIdx + 1 : activeIdx - 1, { manual: true });
    }
  }, { passive: true });
  refsInner.addEventListener('touchcancel', () => { touchActive = false; }, { passive: true });

  document.addEventListener('visibilitychange', syncTimer);

  renderTimer(0);
  renderQuoteWords(quotes[0]!, motion.isReduced());
  if (motion.isReduced()) { hasEntered = true; refsInner.classList.add('in-view'); }

  new IntersectionObserver((entries) => {
    const entry = entries[0];
    if (!entry) return;
    isVisible = entry.isIntersecting && entry.intersectionRatio >= 0.05;
    if (!hasEntered && entry.isIntersecting && entry.intersectionRatio >= 0.08) {
      hasEntered = true;
      refsInner.classList.add('in-view');
      if (!hasUserSwitched) requestAnimationFrame(() => { for (const w of wordNodes) w.classList.add('lit'); });
    }
    syncTimer();
  }, { threshold: [0.05, 0.08] }).observe(refsInner);

  motion.subscribe((reduced) => {
    cancelPendingSwap();
    quoteEl.classList.remove('is-exiting');
    if (reduced) { hasEntered = true; refsInner.classList.add('in-view'); renderQuoteWords(quotes[activeIdx]!, true); }
    resetTimer();
    syncTimer();
  });
}
