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

const COLUMN_WIDTH_RATIOS: Record<CollageColumnKind, number> = {
  'col-tall': 0.5625,
  'col-hero': 0.72,
  'col-pair-a': 0.4,
  'col-pair-b': 0.4,
  'col-land-top': 0.76,
  'col-land-bot': 0.76,
};

const COLUMN_GAP_RATIO = 0.01;
const PATTERN = ['tall', 'land', 'hero', 'pair', 'tall', 'land', 'hero', 'tall', 'pair', 'land', 'tall', 'hero'] as const;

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

export function wrapTrackPos(pos: number, stride: number, minOffset = 0): number {
  if (stride <= 0) return minOffset;
  const shifted = pos - minOffset;
  return (((shifted % stride) + stride) % stride) + minOffset;
}

export function computeCloneColumnCount(
  columns: readonly CollageColumn[],
  targetWidthPx: number,
  collageHeightPx: number,
  fromEnd = false,
): number {
  if (!columns.length || collageHeightPx <= 0 || targetWidthPx <= 0) return 0;
  let covered = 0, count = 0;
  const maxCols = Math.max(columns.length * 2, 24);
  while (covered < targetWidthPx && count < maxCols) {
    const idx = fromEnd
      ? ((columns.length - 1 - (count % columns.length)) + columns.length) % columns.length
      : count % columns.length;
    covered += (COLUMN_WIDTH_RATIOS[columns[idx]!.kind] + COLUMN_GAP_RATIO) * collageHeightPx;
    count++;
  }
  return count;
}
