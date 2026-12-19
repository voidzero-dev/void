import { readFile, readdir } from 'node:fs/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vite-plus/test';
import AreaChart, { areaChartSummary } from '../../ui/components/charts/AreaChart.tsx';
import BarList from '../../ui/components/charts/BarList.tsx';
import { formatBucket, formatCount } from '../../ui/components/charts/format.ts';
import {
  areaPath,
  bandLayout,
  chartColor,
  foldSeries,
  linePath,
  niceStep,
  niceTicks,
  percentOf,
  pointX,
  scaleLinear,
} from '../../ui/components/charts/scale.ts';
import StackedBarChart from '../../ui/components/charts/StackedBarChart.tsx';

describe('scale math', () => {
  it('picks nice whole-number steps', () => {
    expect([0, 0.4, 1, 1.5, 3, 7, 12, 22, 25, 26, 180, 4200].map(niceStep)).toEqual([
      1, 1, 1, 2, 5, 10, 20, 25, 25, 50, 200, 5000,
    ]);
    expect(niceTicks(9)).toEqual([0, 5, 10, 15, 20]);
    expect(niceTicks(120)).toEqual([0, 50, 100, 150, 200]);
    expect(niceTicks(0)).toEqual([0, 1, 2, 3, 4]);
  });

  it('maps values and positions linearly', () => {
    const y = scaleLinear([0, 100], [200, 0]);
    expect(y(0)).toBe(200);
    expect(y(25)).toBe(150);
    expect(scaleLinear([5, 5], [10, 20])(7)).toBe(10);
    expect(pointX(0, 3, 0, 100)).toBe(0);
    expect(pointX(2, 3, 0, 100)).toBe(100);
    expect(pointX(0, 1, 0, 100)).toBe(50);
    const bands = bandLayout(4, 0, 100, 2);
    expect(bands.step).toBe(25);
    expect(bands.width).toBe(23);
    expect(bands.x(1)).toBe(26);
  });

  it('builds short SVG paths and bar widths', () => {
    expect(linePath([0, 10.123], [5, 6])).toBe('M0,5 L10.12,6');
    expect(areaPath([0, 10], [1, 2], [9, 9])).toBe('M0,1 L10,2 L10,9 L0,9 Z');
    expect(areaPath([], [], [])).toBe('');
    expect(percentOf(25, 100)).toBe(25);
    expect(percentOf(5, 0)).toBe(0);
    expect(percentOf(200, 100)).toBe(100);
    expect(chartColor(0)).toBe('var(--chart-1)');
    expect(chartColor(9)).toBe('var(--chart-6)');
  });

  it('folds series past the six chart colors into one', () => {
    const series = Array.from({ length: 8 }, (_, index) => ({
      key: `s${index}`,
      name: `S${index}`,
    }));
    const folded = foldSeries(series, [{ label: 'a', values: [1, 2, 3, 4, 5, 6, 7, 8] }], 'Other');
    expect(folded.series.map((item) => item.name)).toEqual(['S0', 'S1', 'S2', 'S3', 'S4', 'Other']);
    expect(folded.rows[0].values).toEqual([1, 2, 3, 4, 5, 21]);
    expect(foldSeries(series.slice(0, 6), [], 'Other').series).toHaveLength(6);
  });

  it('formats counts and UTC bucket times', () => {
    expect([0, 950, 1000, 12_340, 999_949, 999_950, 4_100_000].map(formatCount)).toEqual([
      '0',
      '950',
      '1k',
      '12.3k',
      '999.9k',
      '1M',
      '4.1M',
    ]);
    expect(formatBucket('2026-11-29T18:00:00Z', 21_600)).toBe('Nov 29 18:00');
    expect(formatBucket('2026-11-29T00:00:00Z', 86_400)).toBe('Nov 29');
  });
});

const points = [
  { label: 'Nov 29 12:00', total: 70, part: 15 },
  { label: 'Nov 29 18:00', total: 50, part: 5 },
];

describe('chart components', () => {
  it('names the area chart for screen readers and adds a numbers table', () => {
    const props = {
      label: 'Page views, last 7 days',
      points,
      totalName: 'Views',
      partName: 'AI & bots',
      restName: 'Humans',
      emptyText: 'No page views.',
    };
    expect(areaChartSummary(props)).toBe(
      'Page views, last 7 days from Nov 29 12:00 to Nov 29 18:00: 120 views, 20 of them AI & bots. Peak 70 at Nov 29 12:00.',
    );
    const html = renderToStaticMarkup(createElement(AreaChart, props));
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="Page views, last 7 days from Nov 29 12:00');
    expect(html).toContain('<summary>Show numbers</summary>');
    expect(html).toContain('<title>Nov 29 12:00: 70 views, 15 AI &amp; bots</title>');
  });

  it('names the stacked bar chart and lists every series', () => {
    const html = renderToStaticMarkup(
      createElement(StackedBarChart, {
        label: 'Page views by visitor',
        otherName: 'Other bots',
        emptyText: 'No page views.',
        series: [
          { key: 'human', name: 'Humans' },
          { key: 'GPTBot', name: 'GPTBot' },
        ],
        rows: [
          { label: 'Nov 29', values: [55, 15] },
          { label: 'Nov 30', values: [45, 5] },
        ],
      }),
    );
    expect(html).toContain(
      'aria-label="Page views by visitor from Nov 29 to Nov 30: Humans 100, GPTBot 20."',
    );
    expect(html).toContain('var(--chart-2)');
    expect(html).toContain('<summary>Show numbers</summary>');
  });

  it('shows the empty text instead of an empty chart', () => {
    const area = renderToStaticMarkup(
      createElement(AreaChart, {
        label: 'Views',
        points: [{ label: 'a', total: 0, part: 0 }],
        totalName: 'Views',
        partName: 'AI & bots',
        restName: 'Humans',
        emptyText: 'Nothing yet.',
      }),
    );
    const bars = renderToStaticMarkup(
      createElement(StackedBarChart, {
        label: 'Views',
        otherName: 'Other',
        emptyText: 'Nothing yet.',
        series: [{ key: 'human', name: 'Humans' }],
        rows: [],
      }),
    );
    const list = renderToStaticMarkup(
      createElement(BarList, { label: 'Pages', rows: [], emptyText: 'Nothing yet.' }),
    );
    for (const html of [area, bars, list]) {
      expect(html).toBe('<p class="chart-empty">Nothing yet.</p>');
    }
  });

  it('renders bar list rows as text with bars sized to the largest row', () => {
    const html = renderToStaticMarkup(
      createElement(BarList, {
        label: 'Pages',
        emptyText: '',
        rows: [
          { key: '/', label: '/', value: 4210 },
          { key: '/<b>', label: '/<b>', value: 1052.5 },
        ],
      }),
    );
    expect(html).toContain('aria-label="Pages"');
    expect(html).toContain('width:100%');
    expect(html).toContain('width:25%');
    expect(html).toContain('4.2k');
    expect(html).toContain('/&lt;b&gt;');
  });

  it('never sets raw HTML', async () => {
    const dir = new URL('../../ui/components/charts/', import.meta.url);
    await Promise.all(
      (await readdir(dir)).map(async (file) => {
        expect(await readFile(new URL(file, dir), 'utf8')).not.toContain('dangerouslySetInnerHTML');
      }),
    );
  });
});

describe('deploy markers and line charts', () => {
  it('puts each deploy in the bucket it went live in, and drops ones outside', async () => {
    const { bucketMarkers } = await import('../../ui/components/charts/markers.ts');
    const times = ['2026-12-07T00:00:00Z', '2026-12-07T06:00:00Z'];
    const markers = bucketMarkers(
      times,
      21_600,
      [
        { id: 'a', deployedAt: '2026-12-07T05:59:59Z' },
        { id: 'b', deployedAt: '2026-12-07T06:00:00Z' },
        { id: 'c', deployedAt: '2026-12-07T12:00:00Z' },
        { id: 'd', deployedAt: 'not a time' },
      ],
      (deploy) => deploy.id,
    );
    expect(markers).toEqual([
      { key: 'a', index: 0, label: 'a' },
      { key: 'b', index: 1, label: 'b' },
    ]);
  });

  it('breaks a line at a missing value and marks estimates in the table', async () => {
    const { default: LineChart, brokenLinePath } =
      await import('../../ui/components/charts/LineChart.tsx');
    expect(brokenLinePath([0, 10, 20, 30], [1, null, 3, 4])).toBe('M0,1 M20,3 L30,4');
    const html = renderToStaticMarkup(
      createElement(LineChart, {
        label: 'p95',
        series: [{ key: 'ssr', name: 'SSR' }],
        rows: [
          { label: 'a', values: [120] },
          { label: 'b', values: [null], approx: true },
          { label: 'c', values: [300], approx: true },
        ],
        format: (value: number) => `${value} ms`,
        emptyText: 'none',
        markers: [{ key: 'dep', index: 1, label: 'Deploy dep' }],
      }),
    );
    expect(html).toContain('<td>≈ 300 ms</td>');
    expect(html).toContain('<td>–</td>');
    expect(html).toContain('class="chart-marker"');
    expect(html).toContain('Deploy dep');
    expect(
      renderToStaticMarkup(
        createElement(LineChart, {
          label: 'p95',
          series: [{ key: 'ssr', name: 'SSR' }],
          rows: [{ label: 'a', values: [null] }],
          format: String,
          emptyText: 'Nothing yet',
        }),
      ),
    ).toContain('Nothing yet');
  });
});
