import { copyTextToClipboard, type LiveAnnouncer } from '../lib/dom';

const RESET_MS = 1600;

export function mountCopyEmailButtons(announce: LiveAnnouncer): void {
  const buttons = document.querySelectorAll<HTMLButtonElement>('button[data-copy-email]');

  buttons.forEach((button) => {
    const email = button.dataset.copyEmail?.trim();
    if (!email) return;
    let resetTimer = 0;

    button.addEventListener('click', async () => {
      const copied = await copyTextToClipboard(email);
      if (copied) {
        button.classList.add('copied');
        announce(`${email} copied to clipboard.`);
        window.clearTimeout(resetTimer);
        resetTimer = window.setTimeout(() => {
          button.classList.remove('copied');
        }, RESET_MS);
        return;
      }
      window.location.href = `mailto:${email}`;
    });
  });
}
