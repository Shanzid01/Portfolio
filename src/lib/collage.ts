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
  | 'col-land-bot'
  | 'col-land-stack'
  | 'col-land-solo';

export interface CollageColumn {
  kind: CollageColumnKind;
  wide?: LatelyItem;
  items: LatelyItem[];
}

type Orientation = 'land' | 'tall' | 'port';

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function classifyItem(item: LatelyItem): Orientation {
  const hasDims = Number.isFinite(item.w) && item.w > 0 && Number.isFinite(item.h) && item.h > 0;
  const ratio = hasDims ? item.w / item.h : 0.75;
  if (ratio >= 1.1) return 'land';
  if (ratio < 0.65 && hasDims && item.w >= 600) return 'tall';
  return 'port';
}

export function packCollageColumns(items: readonly LatelyItem[]): CollageColumn[] {
  if (!items.length) return [];
  const ordered = [...items].sort((a, b) => {
    const ta = Number.isFinite(a.ts) ? a.ts : 0;
    const tb = Number.isFinite(b.ts) ? b.ts : 0;
    return tb - ta;
  });
  const kinds = ordered.map(classifyItem);

  const cols: CollageColumn[] = [];
  let flipLand = false;
  let flipPair = false;
  let lastKind: CollageColumnKind | null = null;
  let i = 0;

  const pushLandMosaic = (wide: LatelyItem, p1: LatelyItem, p2: LatelyItem) => {
    const kind: CollageColumnKind = flipLand ? 'col-land-bot' : 'col-land-top';
    flipLand = !flipLand;
    cols.push({ kind, wide, items: [p1, p2] });
    lastKind = kind;
  };
  const pushPair = (p1: LatelyItem, p2: LatelyItem) => {
    const kind: CollageColumnKind = flipPair ? 'col-pair-b' : 'col-pair-a';
    flipPair = !flipPair;
    cols.push({ kind, items: [p1, p2] });
    lastKind = kind;
  };

  while (i < ordered.length) {
    const k0 = kinds[i]!;
    const k1 = kinds[i + 1];
    const k2 = kinds[i + 2];

    if (k0 === 'tall') {
      cols.push({ kind: 'col-tall', items: [ordered[i]!] });
      lastKind = 'col-tall';
      i += 1;
      continue;
    }

    if (k0 === 'land' && k1 === 'port' && k2 === 'port') {
      pushLandMosaic(ordered[i]!, ordered[i + 1]!, ordered[i + 2]!);
      i += 3;
      continue;
    }
    if (k0 === 'port' && k1 === 'land' && k2 === 'port') {
      pushLandMosaic(ordered[i + 1]!, ordered[i]!, ordered[i + 2]!);
      i += 3;
      continue;
    }
    if (k0 === 'port' && k1 === 'port' && k2 === 'land') {
      pushLandMosaic(ordered[i + 2]!, ordered[i]!, ordered[i + 1]!);
      i += 3;
      continue;
    }

    if (k0 === 'land') {
      if (k1 === 'land') {
        cols.push({ kind: 'col-land-stack', items: [ordered[i]!, ordered[i + 1]!] });
        lastKind = 'col-land-stack';
        i += 2;
      } else {
        cols.push({ kind: 'col-land-solo', items: [ordered[i]!] });
        lastKind = 'col-land-solo';
        i += 1;
      }
      continue;
    }

    const canSoloHero = (ordered[i]!.w || 0) >= 1000 && lastKind !== 'col-hero';
    if (k1 === 'port') {
      if (canSoloHero && k2 === 'port') {
        cols.push({ kind: 'col-hero', items: [ordered[i]!] });
        lastKind = 'col-hero';
        i += 1;
      } else {
        pushPair(ordered[i]!, ordered[i + 1]!);
        i += 2;
      }
      continue;
    }

    cols.push({ kind: 'col-hero', items: [ordered[i]!] });
    lastKind = 'col-hero';
    i += 1;
  }

  return cols;
}

function parseCaptureDate(item: LatelyItem): number | null {
  const isoMatch = ISO_DATE_RE.exec(item.isoDate || '');
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]) - 1;
    if (year >= 1970 && month >= 0 && month <= 11) return Date.UTC(year, month, Number(isoMatch[3]));
  }
  if (Number.isFinite(item.ts) && item.ts > 0 && !Number.isNaN(new Date(item.ts).getTime())) return item.ts;
  return null;
}

function parseYearMonth(item: LatelyItem): { year: number; month: number } | null {
  const ms = parseCaptureDate(item);
  if (ms === null) return null;
  const dt = new Date(ms);
  return { year: dt.getUTCFullYear(), month: dt.getUTCMonth() };
}

export function formatLatelyColophon(items: readonly LatelyItem[], withRange = true): string {
  const count = items.length;
  if (!count) return '';
  const label = count === 1 ? '1 moment' : `${count} moments`;

  let minYM: { year: number; month: number } | null = null;
  let maxYM: { year: number; month: number } | null = null;
  for (const item of withRange ? items : []) {
    const ym = parseYearMonth(item);
    if (!ym) continue;
    const key = ym.year * 12 + ym.month;
    if (!minYM || key < minYM.year * 12 + minYM.month) minYM = ym;
    if (!maxYM || key > maxYM.year * 12 + maxYM.month) maxYM = ym;
  }

  const base =
    !minYM || !maxYM
      ? label
      : minYM.year === maxYM.year && minYM.month === maxYM.month
        ? `${label} \u00b7 ${MONTH_NAMES[maxYM.month]!} ${maxYM.year}`
        : minYM.year === maxYM.year
          ? `${label} \u00b7 ${MONTH_NAMES[minYM.month]!}\u2013${MONTH_NAMES[maxYM.month]!} ${maxYM.year}`
          : `${label} \u00b7 ${MONTH_NAMES[minYM.month]!} ${minYM.year}\u2013${MONTH_NAMES[maxYM.month]!} ${maxYM.year}`;
  return `${base} \u00b7 From iCloud`;
}

export interface CollageTimeline {
  stops: string[];
  end: string;
}

const DAY_PRECISION_SPAN_MS = 75 * 86_400_000;

function formatTimelineDate(ms: number, withDay: boolean): string {
  const dt = new Date(ms);
  const month = MONTH_NAMES[dt.getUTCMonth()]!;
  return withDay ? `${month} ${dt.getUTCDate()}, ${dt.getUTCFullYear()}` : `${month} ${dt.getUTCFullYear()}`;
}

export function buildCollageTimeline(columns: readonly CollageColumn[]): CollageTimeline | null {
  const spans = columns.map((col) =>
    (col.wide ? [col.wide, ...col.items] : col.items).map(parseCaptureDate).filter((ms): ms is number => ms !== null),
  );
  const all = spans.flat();
  if (all.length < 2) return null;
  const newest = Math.max(...all), oldest = Math.min(...all);
  const withDay = newest - oldest < DAY_PRECISION_SPAN_MS;
  let current = newest;
  const stops = spans.map((span) => {
    if (span.length) current = Math.min(current, Math.max(...span));
    return formatTimelineDate(current, withDay);
  });
  const end = formatTimelineDate(oldest, withDay);
  return stops[0] === end ? null : { stops, end };
}
