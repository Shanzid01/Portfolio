export type LiveAnnouncer = (message: string) => void;

const ARROW_CONTROL_SELECTOR =
  'input, textarea, select, [role="tablist"], [role="slider"], [role="listbox"], [role="menu"]';

export function isArrowControlFocused(): boolean {
  const active = document.activeElement;
  return active instanceof HTMLElement && (active.isContentEditable || Boolean(active.closest(ARROW_CONTROL_SELECTOR)));
}

export function scheduleIdle(task: () => void, timeoutMs = 1500, fallbackMs = 200): void {
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(task, { timeout: timeoutMs });
  } else {
    window.setTimeout(task, fallbackMs);
  }
}

export function createLiveAnnouncer(element: HTMLElement | null): LiveAnnouncer {
  let showTimer = 0;
  let clearTimer = 0;

  return (message: string) => {
    if (!element) return;
    window.clearTimeout(showTimer);
    window.clearTimeout(clearTimer);
    element.textContent = '';
    showTimer = window.setTimeout(() => {
      showTimer = 0;
      element.textContent = message;
      clearTimer = window.setTimeout(() => {
        clearTimer = 0;
        element.textContent = '';
      }, 3500);
    }, 30);
  };
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
    }
  }

  const textarea = document.createElement('textarea');
  const activeElement = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  try {
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;font-size:16px';
    document.body.append(textarea);
    textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
    activeElement?.focus({ preventScroll: true });
  }
}
