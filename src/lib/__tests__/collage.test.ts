import { describe, expect, it } from 'vitest';
import {
  formatLatelyColophon,
  packCollageColumns,
  type LatelyItem,
} from '../collage';

function makeItem(id: string, w: number, h: number, isoDate = '2026-10-01', ts = 1790812800000): LatelyItem {
  return {
    id,
    src: `/media/lately/${id}.webp`,
    w,
    h,
    isoDate,
    date: 'Oct 1, 2026',
    ts,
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

describe('formatLatelyColophon', () => {
  it('formats empty, single-month, same-year, cross-year, and missing-date albums cleanly', () => {
    expect(formatLatelyColophon([])).toBe('');
    expect(formatLatelyColophon([makeItem('a', 1000, 1000, '2026-12-19')])).toBe('1 moment \u00b7 Dec 2026');
    expect(
      formatLatelyColophon([
        makeItem('a', 1000, 1000, '2026-12-19'),
        makeItem('b', 1000, 1000, '2026-07-09'),
        makeItem('c', 1000, 1000, '2026-10-03'),
      ]),
    ).toBe('3 moments \u00b7 Jul\u2013Dec 2026');
    expect(
      formatLatelyColophon([
        makeItem('a', 1000, 1000, '2026-12-19'),
        makeItem('b', 1000, 1000, '2025-11-04'),
      ]),
    ).toBe('2 moments \u00b7 Nov 2025\u2013Dec 2026');
    expect(formatLatelyColophon([makeItem('a', 1000, 1000, '', 0), makeItem('b', 1000, 1000, 'bad', NaN)])).toBe(
      '2 moments',
    );
    expect(
      formatLatelyColophon([
        makeItem('a', 1000, 1000, '', Date.UTC(2026, 0, 15)),
        makeItem('b', 1000, 1000, 'invalid', Date.UTC(2026, 11, 20)),
      ]),
    ).toBe('2 moments \u00b7 Jan\u2013Dec 2026');
    expect(
      formatLatelyColophon([
        makeItem('a', 1000, 1000, '2026-00-01', 0),
        makeItem('b', 1000, 1000, '2026-13-01', 0),
        makeItem('c', 1000, 1000, '1969-12-31', 0),
        makeItem('d', 1000, 1000, '', 1e20),
      ]),
    ).toBe('4 moments');
  });
});
