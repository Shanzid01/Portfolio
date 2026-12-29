export interface LatelyItem {
  id: string;
  src: string;
  videoSrc?: string;
  w: number;
  h: number;
  isoDate: string;
  date: string;
  ts: number;
  alt: string;
}

export type CollageColumnKind =
  | 'col-tall'
  | 'col-hero'
  | 'col-pair-a'
  | 'col-pair-b'
  | 'col-land-top'
  | 'col-land-bot';

export interface CollageColumn {
  kind: CollageColumnKind;
  wide?: LatelyItem;
  items: LatelyItem[];
}

const PATTERN = ['tall', 'land', 'hero', 'pair', 'tall', 'land', 'hero', 'tall', 'pair', 'land', 'tall', 'hero'] as const;
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-\d{2}$/;

export function packCollageColumns(items: readonly LatelyItem[]): CollageColumn[] {
  const landscapes: LatelyItem[] = [];
  const talls: LatelyItem[] = [];
  const portraits: LatelyItem[] = [];

  for (const item of items) {
    const ratio = (item.w || 3) / (item.h || 4);
    if (ratio >= 1.1) landscapes.push(item);
    else if (ratio < 0.65 && (item.w || 0) >= 600) talls.push(item);
    else portraits.push(item);
  }

  const cols: CollageColumn[] = [];
  let flipLand = false;
  let flipPair = false;
  const takeHeroPortrait = () => {
    const idx = portraits.findIndex((p) => (p.w || 0) >= 1000);
    return (idx >= 0 ? portraits.splice(idx, 1)[0] : portraits.shift())!;
  };
  const pushLand = () => {
    const kind: CollageColumnKind = flipLand ? 'col-land-bot' : 'col-land-top';
    flipLand = !flipLand;
    cols.push({ kind, wide: landscapes.shift()!, items: [portraits.shift()!, portraits.shift()!] });
  };
  const pushPair = () => {
    const kind: CollageColumnKind = flipPair ? 'col-pair-b' : 'col-pair-a';
    flipPair = !flipPair;
    cols.push({ kind, items: [portraits.shift()!, portraits.shift()!] });
  };

  let step = 0;
  while (landscapes.length || talls.length || portraits.length) {
    const want = PATTERN[step++ % PATTERN.length];
    if (want === 'tall' && talls.length) cols.push({ kind: 'col-tall', items: [talls.shift()!] });
    else if (want === 'land' && landscapes.length && portraits.length >= 2) pushLand();
    else if (want === 'hero' && portraits.length) cols.push({ kind: 'col-hero', items: [takeHeroPortrait()] });
    else if (want === 'pair' && portraits.length >= 2) pushPair();
    else if (landscapes.length && portraits.length >= 2) pushLand();
    else if (talls.length) cols.push({ kind: 'col-tall', items: [talls.shift()!] });
    else if (portraits.length >= 2) pushPair();
    else if (portraits.length === 1) cols.push({ kind: 'col-hero', items: [portraits.shift()!] });
    else if (landscapes.length) cols.push({ kind: 'col-hero', items: [landscapes.shift()!] });
  }
  return cols;
}

function parseYearMonth(item: LatelyItem): { year: number; month: number } | null {
  const isoMatch = ISO_DATE_RE.exec(item.isoDate || '');
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]) - 1;
    if (year >= 1970 && month >= 0 && month <= 11) return { year, month };
  }
  if (Number.isFinite(item.ts) && item.ts > 0) {
    const dt = new Date(item.ts);
    if (!Number.isNaN(dt.getTime())) {
      return { year: dt.getUTCFullYear(), month: dt.getUTCMonth() };
    }
  }
  return null;
}

export function formatLatelyColophon(items: readonly LatelyItem[]): string {
  const count = items.length;
  if (!count) return '';
  const label = count === 1 ? '1 moment' : `${count} moments`;

  let minYM: { year: number; month: number } | null = null;
  let maxYM: { year: number; month: number } | null = null;
  for (const item of items) {
    const ym = parseYearMonth(item);
    if (!ym) continue;
    const key = ym.year * 12 + ym.month;
    if (!minYM || key < minYM.year * 12 + minYM.month) minYM = ym;
    if (!maxYM || key > maxYM.year * 12 + maxYM.month) maxYM = ym;
  }

  if (!minYM || !maxYM) return label;
  const startMon = MONTH_NAMES[minYM.month]!;
  const endMon = MONTH_NAMES[maxYM.month]!;
  if (minYM.year === maxYM.year && minYM.month === maxYM.month) {
    return `${label} \u00b7 ${endMon} ${maxYM.year}`;
  }
  if (minYM.year === maxYM.year) {
    return `${label} \u00b7 ${startMon}\u2013${endMon} ${maxYM.year}`;
  }
  return `${label} \u00b7 ${startMon} ${minYM.year}\u2013${endMon} ${maxYM.year}`;
}
