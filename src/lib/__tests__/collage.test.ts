import { describe, expect, it } from 'vitest';
import {
  buildCollageTimeline,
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
  it('preserves newest-first chronological order across mixed tall, landscape, and portrait moments without dropping or duplicating items', () => {
    const items: LatelyItem[] = [
      makeItem('old_tall', 1330, 2364, '2025-12-23', Date.UTC(2025, 11, 23)),
      makeItem('newest_tall', 1330, 2365, '2026-12-18', Date.UTC(2026, 11, 18)),
      makeItem('sep_land', 2048, 1536, '2026-09-12', Date.UTC(2026, 8, 12)),
      makeItem('jul16_land', 2048, 1536, '2026-07-16', Date.UTC(2026, 6, 16)),
      makeItem('jul15_p1', 1536, 2048, '2026-07-15', Date.UTC(2026, 6, 15, 12)),
      makeItem('jul15_land', 1920, 1080, '2026-07-15', Date.UTC(2026, 6, 15, 11)),
      makeItem('jul15_p2', 1536, 2048, '2026-07-15', Date.UTC(2026, 6, 15, 10)),
      makeItem('feb_p1', 1536, 2048, '2026-02-06', Date.UTC(2026, 1, 6)),
      makeItem('feb_p2', 1536, 2048, '2026-02-02', Date.UTC(2026, 1, 2)),
    ];

    const columns = packCollageColumns(items);
    expect(columns.map((c) => c.kind)).toEqual([
      'col-tall',
      'col-land-stack',
      'col-land-top',
      'col-pair-a',
      'col-tall',
    ]);
    expect(columns[0]!.items[0]!.id).toBe('newest_tall');
    expect(columns[1]!.items.map((i) => i.id)).toEqual(['sep_land', 'jul16_land']);
    expect(columns[2]!.wide?.id).toBe('jul15_land');
    expect(columns[2]!.items.map((i) => i.id)).toEqual(['jul15_p1', 'jul15_p2']);
    expect(columns[3]!.items.map((i) => i.id)).toEqual(['feb_p1', 'feb_p2']);
    expect(columns[4]!.items[0]!.id).toBe('old_tall');

    const ids = columns.flatMap((c) => [...(c.wide ? [c.wide.id] : []), ...c.items.map((i) => i.id)]);
    expect(ids.sort()).toEqual(items.map((i) => i.id).sort());

    for (let idx = 0; idx + 1 < columns.length; idx++) {
      const curTs = [...(columns[idx]!.wide ? [columns[idx]!.wide!.ts] : []), ...columns[idx]!.items.map((x) => x.ts)];
      const nextTs = [...(columns[idx + 1]!.wide ? [columns[idx + 1]!.wide!.ts] : []), ...columns[idx + 1]!.items.map((x) => x.ts)];
      expect(Math.min(...curTs)).toBeGreaterThanOrEqual(Math.max(...nextTs));
    }
  });

  it('gives landscape-only and lone-landscape albums landscape-proportioned columns instead of portrait col-hero', () => {
    const pairLand = packCollageColumns([makeItem('l1', 2048, 1365), makeItem('l2', 1920, 1080)]);
    expect(pairLand.map((c) => c.kind)).toEqual(['col-land-stack']);
    expect(pairLand[0]!.items.map((i) => i.id)).toEqual(['l1', 'l2']);

    const threeLand = packCollageColumns([
      makeItem('l1', 2048, 1365),
      makeItem('l2', 1920, 1080),
      makeItem('l3', 1920, 1080),
    ]);
    expect(threeLand.map((c) => c.kind)).toEqual(['col-land-stack', 'col-land-solo']);
    expect(threeLand[1]!.items.map((i) => i.id)).toEqual(['l3']);

    const mixed = packCollageColumns([makeItem('l1', 2048, 1365), makeItem('p1', 1536, 2048)]);
    expect(mixed.map((c) => c.kind)).toEqual(['col-land-solo', 'col-hero']);
    expect(mixed.flatMap((c) => c.items.map((i) => i.id))).toEqual(['l1', 'p1']);
  });

  it('demotes narrow low-res verticals out of col-tall, alternates col-hero and pairs for runs of portraits, and alternates land variants', () => {
    const items = [
      makeItem('tiny_tall', 310, 552, '2026-12-10', Date.UTC(2026, 11, 10)),
      makeItem('p1', 800, 1000, '2026-12-09', Date.UTC(2026, 11, 9)),
      makeItem('hires_p', 1536, 2048, '2026-12-08', Date.UTC(2026, 11, 8)),
      makeItem('p2', 1536, 2048, '2026-12-07', Date.UTC(2026, 11, 7)),
      makeItem('p3', 1536, 2048, '2026-12-06', Date.UTC(2026, 11, 6)),
      makeItem('l1', 2048, 1536, '2026-12-05', Date.UTC(2026, 11, 5)),
      makeItem('p4', 1536, 2048, '2026-12-04', Date.UTC(2026, 11, 4)),
      makeItem('p5', 1536, 2048, '2026-12-03', Date.UTC(2026, 11, 3)),
      makeItem('l2', 2048, 1536, '2026-12-02', Date.UTC(2026, 11, 2)),
      makeItem('p6', 1536, 2048, '2026-12-01', Date.UTC(2026, 11, 1)),
      makeItem('p7', 1536, 2048, '2026-11-30', Date.UTC(2026, 10, 30)),
    ];

    const columns = packCollageColumns(items);
    expect(columns.some((c) => c.kind === 'col-tall')).toBe(false);
    expect(columns.map((c) => c.kind)).toEqual([
      'col-pair-a',
      'col-hero',
      'col-land-top',
      'col-land-bot',
      'col-pair-b',
    ]);
    expect(columns[1]!.items[0]!.id).toBe('hires_p');
  });

  it('handles landscape-first L,P,P triples, long high-res portrait runs, and invalid timestamps or partial dimensions', () => {
    const lpp = packCollageColumns([
      makeItem('l1', 2048, 1536, '2026-12-10', Date.UTC(2026, 11, 10)),
      makeItem('p1', 1536, 2048, '2026-12-09', Date.UTC(2026, 11, 9)),
      makeItem('p2', 1536, 2048, '2026-12-08', Date.UTC(2026, 11, 8)),
    ]);
    expect(lpp.map((c) => c.kind)).toEqual(['col-land-top']);
    expect(lpp[0]!.wide?.id).toBe('l1');
    expect(lpp[0]!.items.map((i) => i.id)).toEqual(['p1', 'p2']);

    const portraitRun = packCollageColumns(
      Array.from({ length: 6 }, (_, idx) =>
        makeItem(`p${idx}`, 1536, 2048, `2026-12-0${9 - idx}`, Date.UTC(2026, 11, 9 - idx)),
      ),
    );
    expect(portraitRun.map((c) => c.kind)).toEqual(['col-hero', 'col-pair-a', 'col-hero', 'col-pair-b']);

    const edgeItems = [
      makeItem('bad_ts', 800, 0, '', NaN),
      makeItem('dated', 1200, NaN, '2026-12-01', Date.UTC(2026, 11, 1)),
      makeItem('neg_h', 1000, -1000, '', Infinity),
    ];
    const edgeCols = packCollageColumns(edgeItems);
    expect(edgeCols.flatMap((c) => c.items.map((i) => i.id))).toEqual(['dated', 'bad_ts', 'neg_h']);
    expect(edgeCols.every((c) => c.kind === 'col-hero' || c.kind === 'col-pair-a')).toBe(true);
  });

  it('returns an empty array for empty input', () => {
    expect(packCollageColumns([])).toEqual([]);
  });
});

describe('formatLatelyColophon', () => {
  it('formats empty, single-month, same-year, cross-year, and missing-date albums cleanly', () => {
    expect(formatLatelyColophon([])).toBe('');
    expect(formatLatelyColophon([makeItem('a', 1000, 1000, '2026-12-19')])).toBe(
      '1 moment \u00b7 Dec 2026 \u00b7 From iCloud',
    );
    expect(
      formatLatelyColophon([
        makeItem('a', 1000, 1000, '2026-12-19'),
        makeItem('b', 1000, 1000, '2026-07-09'),
        makeItem('c', 1000, 1000, '2026-10-03'),
      ]),
    ).toBe('3 moments \u00b7 Jul\u2013Dec 2026 \u00b7 From iCloud');
    expect(
      formatLatelyColophon([
        makeItem('a', 1000, 1000, '2026-12-19'),
        makeItem('b', 1000, 1000, '2025-11-04'),
      ]),
    ).toBe('2 moments \u00b7 Nov 2025\u2013Dec 2026 \u00b7 From iCloud');
    expect(formatLatelyColophon([makeItem('a', 1000, 1000, '', 0), makeItem('b', 1000, 1000, 'bad', NaN)])).toBe(
      '2 moments \u00b7 From iCloud',
    );
    expect(
      formatLatelyColophon([
        makeItem('a', 1000, 1000, '', Date.UTC(2026, 0, 15)),
        makeItem('b', 1000, 1000, 'invalid', Date.UTC(2026, 11, 20)),
      ]),
    ).toBe('2 moments \u00b7 Jan\u2013Dec 2026 \u00b7 From iCloud');
    expect(
      formatLatelyColophon([
        makeItem('a', 1000, 1000, '2026-00-01', 0),
        makeItem('b', 1000, 1000, '2026-13-01', 0),
        makeItem('c', 1000, 1000, '1969-12-31', 0),
        makeItem('d', 1000, 1000, '', 1e20),
      ]),
    ).toBe('4 moments \u00b7 From iCloud');
  });
});

describe('buildCollageTimeline', () => {
  const dated = (id: string, iso: string, w = 1330, h = 2364) => makeItem(id, w, h, iso, Date.parse(iso));
  const timelineOf = (items: LatelyItem[]) => buildCollageTimeline(packCollageColumns(items));

  it('labels columns by month from newest to oldest', () => {
    expect(timelineOf([dated('b', '2026-07-15'), dated('c', '2025-12-23'), dated('a', '2026-12-18')])).toEqual({
      stops: ['Dec 2026', 'Jul 2026', 'Dec 2025'],
      end: 'Dec 2025',
    });
  });

  it('ends on the oldest moment even when it shares a column with a newer one', () => {
    const timeline = timelineOf([dated('a', '2026-12-18'), dated('b', '2026-03-02', 2048, 1536), dated('c', '2026-01-20', 2048, 1536)]);
    expect(timeline).toEqual({ stops: ['Dec 2026', 'Mar 2026'], end: 'Jan 2026' });
  });

  it('switches to day precision for albums spanning a few weeks', () => {
    expect(timelineOf([dated('a', '2026-12-18'), dated('b', '2026-12-02')])).toEqual({
      stops: ['Dec 18, 2026', 'Dec 2, 2026'],
      end: 'Dec 2, 2026',
    });
  });

  it('carries the previous date through undated columns', () => {
    const timeline = buildCollageTimeline([
      { kind: 'col-tall', items: [dated('a', '2026-12-18')] },
      { kind: 'col-tall', items: [makeItem('x', 1000, 1000, '', 0)] },
      { kind: 'col-tall', items: [makeItem('b', 1000, 1000, '', Date.UTC(2026, 4, 5))] },
    ]);
    expect(timeline?.stops).toEqual(['Dec 2026', 'Dec 2026', 'May 2026']);
  });

  it('is omitted when there is no span of time to show', () => {
    expect(timelineOf([])).toBeNull();
    expect(timelineOf([dated('a', '2026-12-18')])).toBeNull();
    expect(timelineOf([dated('a', '2026-12-18'), dated('b', '2026-12-18')])).toBeNull();
    expect(timelineOf([makeItem('a', 1000, 1000, '', 0), makeItem('b', 1000, 1000, '', 0)])).toBeNull();
  });

  it('lets the colophon leave the date range to the timeline', () => {
    expect(formatLatelyColophon([dated('a', '2026-12-18'), dated('b', '2026-01-02')], false)).toBe('2 moments \u00b7 From iCloud');
  });
});
