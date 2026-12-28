import { describe, expect, it } from 'vitest';
import {
  computeCloneColumnCount,
  packCollageColumns,
  wrapTrackPos,
  type CollageColumn,
  type LatelyItem,
} from '../collage';

function makeItem(id: string, w: number, h: number): LatelyItem {
  return {
    id,
    src: `/media/lately/${id}.webp`,
    w,
    h,
    isoDate: '2026-10-01',
    date: 'Oct 1, 2026',
    ts: 1790812800000,
    alt: `Sample ${id}`,
  };
}

describe('packCollageColumns', () => {
  it('assigns tall, landscape+2-portrait, hero, and pair modules without dropping or duplicating any item', () => {
    const items: LatelyItem[] = [
      makeItem('t1', 1330, 2364),
      makeItem('l1', 2048, 1536),
      makeItem('p1', 1536, 2048),
      makeItem('p2', 1536, 2048),
      makeItem('p3', 1536, 2048),
      makeItem('p4', 1536, 2048),
      makeItem('p5', 1536, 2048),
    ];

    const columns = packCollageColumns(items);
    expect(columns.map((c) => c.kind)).toEqual([
      'col-tall',
      'col-land-top',
      'col-hero',
      'col-pair-a',
    ]);
    expect(columns[0]!.items.map((i) => i.id)).toEqual(['t1']);
    expect(columns[1]!.wide?.id).toBe('l1');
    expect(columns[1]!.items).toHaveLength(2);
    expect(columns[2]!.items).toHaveLength(1);
    expect(columns[3]!.items).toHaveLength(2);

    const ids = columns.flatMap((c) => [...(c.wide ? [c.wide.id] : []), ...c.items.map((i) => i.id)]);
    expect(ids.sort()).toEqual(items.map((i) => i.id).sort());
  });

  it('drains landscape-only and 1-landscape+1-portrait albums into col-hero without undefined items', () => {
    const landOnly = packCollageColumns([makeItem('l1', 2048, 1365), makeItem('l2', 1920, 1080)]);
    expect(landOnly.map((c) => c.kind)).toEqual(['col-hero', 'col-hero']);
    expect(landOnly.flatMap((c) => c.items.map((i) => i.id))).toEqual(['l1', 'l2']);

    const mixed = packCollageColumns([makeItem('l1', 2048, 1365), makeItem('p1', 1536, 2048)]);
    expect(mixed.map((c) => c.kind)).toEqual(['col-hero', 'col-hero']);
    expect(mixed.every((c) => c.items.every(Boolean))).toBe(true);
    expect(mixed.flatMap((c) => c.items.map((i) => i.id)).sort()).toEqual(['l1', 'p1']);
  });

  it('demotes narrow low-res verticals out of col-tall, prefers >=1000px portraits for col-hero, and alternates land/pair variants', () => {
    const items = [
      makeItem('tiny_tall', 310, 552),
      makeItem('p2', 800, 1000),
      makeItem('p3', 800, 1000),
      makeItem('p4', 800, 1000),
      makeItem('p5', 800, 1000),
      makeItem('hires_port', 1536, 2048),
      makeItem('p6', 800, 1000),
      makeItem('l1', 2048, 1536),
      makeItem('l2', 2048, 1536),
    ];

    const columns = packCollageColumns(items);
    expect(columns.some((c) => c.kind === 'col-tall')).toBe(false);
    const heroCol = columns.find((c) => c.kind === 'col-hero');
    expect(heroCol?.items[0]?.id).toBe('hires_port');
    expect(columns.filter((c) => c.kind.startsWith('col-land-')).map((c) => c.kind)).toEqual([
      'col-land-top',
      'col-land-bot',
    ]);
  });

  it('returns an empty array for empty input', () => {
    expect(packCollageColumns([])).toEqual([]);
  });
});

describe('wrapTrackPos', () => {
  it('preserves modular congruence and exact boundaries inside [minOffset, minOffset + stride)', () => {
    const stride = 2400;
    const minOffset = -395;
    const cases: Array<[number, number]> = [
      [-5200, 2000],
      [-396, 2004],
      [-395, -395],
      [0, 0],
      [2004, 2004],
      [2005, -395],
      [4405, -395],
      [7500, 300],
    ];

    for (const [input, expected] of cases) {
      const wrapped = wrapTrackPos(input, stride, minOffset);
      expect(wrapped).toBe(expected);
      expect(Math.abs((wrapped - input) % stride)).toBe(0);
    }
  });

  it('returns minOffset when stride is zero or negative', () => {
    expect(wrapTrackPos(420, 0, -100)).toBe(-100);
    expect(wrapTrackPos(420, -50, 0)).toBe(0);
  });
});

describe('computeCloneColumnCount', () => {
  it('distinguishes forward vs reverse (fromEnd) widths across unequal columns and handles guard boundaries', () => {
    const cols: CollageColumn[] = [
      { kind: 'col-pair-a', items: [makeItem('a', 1000, 1200), makeItem('b', 1000, 1200)] },
      { kind: 'col-tall', items: [makeItem('c', 1000, 1800)] },
      { kind: 'col-land-top', wide: makeItem('d', 1800, 1000), items: [makeItem('e', 1000, 1200), makeItem('f', 1000, 1200)] },
    ];

    expect(computeCloneColumnCount(cols, 400, 600, false)).toBe(2);
    expect(computeCloneColumnCount(cols, 400, 600, true)).toBe(1);
    expect(computeCloneColumnCount(cols, 1450, 600, false)).toBe(5);
    expect(computeCloneColumnCount(cols, 1450, 600, true)).toBe(4);
    expect(computeCloneColumnCount([], 1800, 600, false)).toBe(0);
    expect(computeCloneColumnCount(cols, 0, 600, false)).toBe(0);
    expect(computeCloneColumnCount(cols, 1800, 0, false)).toBe(0);
    expect(computeCloneColumnCount(cols, 999999, 600, false)).toBe(24);
  });
});
