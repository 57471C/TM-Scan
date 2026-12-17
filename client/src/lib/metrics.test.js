import assert from 'node:assert/strict';
import test from 'node:test';
import {
  databaseUrl,
  durationPlot,
  metricFilename,
  metricTemplateIds,
  metricsLogText,
  pieSlices,
  rowsForGrants,
  snapshotRow,
  stageTimes,
  summarizeMetrics
} from './metrics.js';

const now = new Date('2026-12-17T12:00:00.000Z');

test('databaseUrl uses the override and otherwise the local cluster', () => {
  assert.equal(databaseUrl({}), 'postgresql://tm_scan@127.0.0.1:5434/tm_scan');
  assert.equal(databaseUrl({ TM_SCAN_DATABASE_URL: '  postgresql://other@127.0.0.1:5432/tm_scan  ' }), 'postgresql://other@127.0.0.1:5432/tm_scan');
});

test('metricsLogText removes a postgres URL', () => {
  const text = metricsLogText(new Error('connect failed postgresql://tm_scan:secret@127.0.0.1:5434/tm_scan extra'));
  assert.equal(text.includes('postgresql://'), false);
  assert.equal(text.includes('secret'), false);
  assert.equal(text.includes('extra'), true);
});

test('metricFilename rejects paths and control characters', () => {
  assert.equal(metricFilename(' job.pdf '), 'job.pdf');
  assert.equal(metricFilename('../job.pdf'), null);
  assert.equal(metricFilename('a/b.pdf'), null);
  assert.equal(metricFilename('a\\b.pdf'), null);
  assert.equal(metricFilename('bad\nname.pdf'), null);
  assert.equal(metricFilename(''), null);
});

test('stageTimes sets only the column for that stage', () => {
  const at = '2026-12-17T01:02:03.000Z';
  assert.deepEqual(stageTimes('intake', at), {
    status: 'intake',
    intake_time: at,
    review_time: null,
    processed_time: null,
    exception_time: null
  });
  assert.equal(stageTimes('review', at).review_time, at);
  assert.equal(stageTimes('processed', at).processed_time, at);
  assert.equal(stageTimes('exceptions', at).exception_time, at);
  const archived = stageTimes('archived', at);
  assert.equal(archived.intake_time, null);
  assert.equal(archived.review_time, null);
  assert.equal(archived.processed_time, null);
  assert.equal(archived.exception_time, null);
  assert.equal(stageTimes('deleted', at), null);
});

test('snapshotRow copies the stage time and keeps archive processed time', () => {
  const mtime = new Date('2026-12-17T08:00:00.000Z');
  const intake = snapshotRow({ filename: 'new.pdf', status: 'intake', sidecar: null, mtime });
  assert.equal(intake.templateId, null);
  assert.equal(intake.intake_time, mtime.toISOString());
  assert.equal(intake.processed_time, null);

  const review = snapshotRow({
    filename: 'card.pdf',
    status: 'review',
    mtime,
    sidecar: { template_id: 'Production_jobcard', processed_at: '2026-12-17T07:00:00.000Z' }
  });
  assert.equal(review.templateId, 'Production_jobcard');
  assert.equal(review.intake_time, '2026-12-17T07:00:00.000Z');
  assert.equal(review.review_time, '2026-12-17T07:00:00.000Z');

  const archived = snapshotRow({
    filename: 'old.pdf',
    status: 'archived',
    mtime,
    sidecar: { template_id: 'swp', processed_at: '2026-12-01T00:00:00.000Z', archived_at: '2026-12-02T00:00:00.000Z' }
  });
  assert.equal(archived.intake_time, '2026-12-01T00:00:00.000Z');
  assert.equal(archived.processed_time, '2026-12-02T00:00:00.000Z');
});

test('summarizeMetrics counts windows, queues, rates, and duration', () => {
  const summary = summarizeMetrics(
    [
      {
        template_id: 'swp',
        status: 'processed',
        intake_time: '2026-12-17T11:40:00.000Z',
        processed_time: '2026-12-17T12:00:00.000Z',
        review_time: null,
        exception_time: null
      },
      {
        template_id: 'swp',
        status: 'archived',
        intake_time: '2026-12-10T00:00:00.000Z',
        processed_time: '2026-12-10T03:00:00.000Z',
        review_time: null,
        exception_time: null
      },
      {
        template_id: 'swp',
        status: 'exceptions',
        intake_time: '2026-12-11T00:00:00.000Z',
        exception_time: '2026-12-11T00:00:00.000Z',
        processed_time: null,
        review_time: null
      },
      {
        template_id: 'swp',
        status: 'processed',
        intake_time: '2026-10-01T00:00:00.000Z',
        processed_time: '2026-10-01T00:00:00.000Z',
        review_time: null,
        exception_time: null
      },
      {
        template_id: 'AccountsAP',
        status: 'review',
        intake_time: '2026-12-17T09:00:00.000Z',
        review_time: '2026-12-17T09:00:00.000Z',
        processed_time: null,
        exception_time: null
      },
      {
        template_id: null,
        status: 'intake',
        intake_time: '2026-12-17T10:00:00.000Z',
        review_time: null,
        processed_time: null,
        exception_time: null
      }
    ],
    now
  );

  assert.deepEqual(summary.processed, { h24: 1, d7: 1, d30: 2 });
  assert.deepEqual(summary.queues, { intake: 1, review: 1, processed: 2, exceptions: 1 });
  assert.deepEqual(summary.mix, [
    { templateId: 'swp', count: 2 }
  ]);
  assert.equal(summary.durations.find((bucket) => bucket.id === '5m-30m').count, 1);
  assert.equal(summary.durations.find((bucket) => bucket.id === '2h-24h').count, 1);
  assert.deepEqual(
    summary.points.map((point) => point.durationMs),
    [3 * 60 * 60 * 1000, 20 * 60 * 1000]
  );
  const swp = summary.templates.find((item) => item.templateId === 'swp');
  assert.equal(swp.total, 4);
  assert.equal(swp.success, 3);
  assert.equal(swp.exceptions, 1);
  assert.equal(swp.review, 0);
  assert.equal(swp.successRate, 0.75);
  assert.equal(swp.exceptionRate, 0.25);
  const accounts = summary.templates.find((item) => item.templateId === 'AccountsAP');
  assert.equal(accounts.review, 1);
  assert.equal(accounts.successRate, null);
  assert.equal(accounts.exceptionRate, 0);
  assert.equal(summary.perMinute, 1);
});

test('the processing-time graph skips exceptions', () => {
  const summary = summarizeMetrics(
    [
      {
        template_id: 'swp',
        status: 'exceptions',
        intake_time: '2026-12-17T11:59:00.000Z',
        processed_time: '2026-12-17T12:00:00.000Z',
        review_time: null
      },
      {
        template_id: 'swp',
        status: 'archived',
        intake_time: '2026-12-17T11:50:00.000Z',
        processed_time: '2026-12-17T11:59:30.000Z',
        review_time: '2026-12-17T11:55:00.000Z'
      }
    ],
    now
  );
  assert.equal(summary.processed.d30, 2);
  assert.equal(summary.perMinute, 1);
  assert.equal(summary.points.length, 1);
  assert.equal(summary.points[0].durationMs, 9.5 * 60 * 1000);
  assert.equal(summary.durations.reduce((sum, bucket) => sum + bucket.count, 0), 1);
  assert.equal(summary.queues.exceptions, 1);
  assert.equal(summary.mix[0].count, 2);
  const swp = summary.templates.find((item) => item.templateId === 'swp');
  assert.equal(swp.success, 1);
  assert.equal(swp.exceptions, 1);
  assert.equal(swp.review, 1);
  assert.equal(swp.successRate, 0.5);
});

test('by template review counts partial matches that are still waiting or later approved', () => {
  const summary = summarizeMetrics(
    [
      {
        template_id: 'swp',
        status: 'review',
        intake_time: '2026-12-17T09:00:00.000Z',
        review_time: null,
        processed_time: null
      },
      {
        template_id: 'swp',
        status: 'archived',
        intake_time: '2026-12-10T00:00:00.000Z',
        processed_time: '2026-12-10T01:00:00.000Z',
        review_time: '2026-12-10T00:30:00.000Z'
      },
      {
        template_id: 'swp',
        status: 'processed',
        intake_time: '2026-12-17T11:00:00.000Z',
        processed_time: '2026-12-17T11:10:00.000Z',
        review_time: null
      }
    ],
    now
  );
  const swp = summary.templates.find((item) => item.templateId === 'swp');
  assert.equal(swp.total, 3);
  assert.equal(swp.review, 2);
  assert.equal(swp.success, 2);
  assert.equal(swp.exceptions, 0);
  assert.equal(swp.successRate, 1);
});

test('docs per minute ignores a finish older than 60 seconds', () => {
  const summary = summarizeMetrics(
    [
      {
        template_id: 'swp',
        status: 'processed',
        intake_time: '2026-12-17T11:59:20.000Z',
        processed_time: '2026-12-17T11:59:30.000Z'
      },
      {
        template_id: 'swp',
        status: 'processed',
        intake_time: '2026-12-17T11:57:00.000Z',
        processed_time: '2026-12-17T11:58:00.000Z'
      }
    ],
    now
  );
  assert.equal(summary.perMinute, 1);
  assert.equal(summary.processed.d30, 2);
});

test('the processing-time plot puts later documents to the right and faster ones above 1s', () => {
  const at = now.getTime();
  const plot = durationPlot(
    [
      { at: at - 30 * 24 * 60 * 60 * 1000, durationMs: 30 * 1000 },
      { at, durationMs: 20 * 60 * 1000 },
      { at: at - 1000, durationMs: 200 }
    ],
    at
  );
  const yOf = Object.fromEntries(plot.yTicks.map((tick) => [tick.label, tick.y]));
  assert.equal(plot.dots.length, 3);
  assert.ok(plot.dots[0].x < plot.dots[1].x);
  assert.ok(plot.dots[0].y < plot.dots[1].y);
  assert.equal(plot.dots[0].bucketId, 'under-1m');
  assert.equal(plot.dots[1].bucketId, '5m-30m');
  assert.equal(plot.dots[2].bucketId, 'under-1m');
  assert.ok(yOf['100ms'] < yOf['250ms']);
  assert.ok(yOf['250ms'] < yOf['500ms']);
  assert.ok(yOf['500ms'] < yOf['1s']);
  assert.ok(plot.dots[2].y < yOf['1s']);
  assert.ok(plot.dots[1].y > yOf['1s']);
  assert.equal(plot.xTicks.length, 3);
  assert.equal(plot.yTicks.length, 9);
  assert.equal(plot.dots[2].title.includes('ms'), true);
});

test('a processed time exactly 24 hours ago still counts', () => {
  const summary = summarizeMetrics(
    [
      {
        template_id: 'swp',
        status: 'processed',
        intake_time: '2026-12-16T12:00:00.000Z',
        processed_time: '2026-12-16T12:00:00.000Z'
      }
    ],
    now
  );
  assert.equal(summary.processed.h24, 1);
  const older = summarizeMetrics(
    [
      {
        template_id: 'swp',
        status: 'processed',
        intake_time: '2026-12-16T11:59:59.999Z',
        processed_time: '2026-12-16T11:59:59.999Z'
      }
    ],
    now
  );
  assert.equal(older.processed.h24, 0);
  assert.equal(older.processed.d7, 1);
});

test('rowsForGrants keeps unmatched rows only for an unfiltered reader', () => {
  const rows = [{ template_id: 'swp' }, { template_id: null }, { template_id: 'AccountsAP' }];
  assert.equal(rowsForGrants(rows, null).length, 3);
  assert.deepEqual(rowsForGrants(rows, ['swp']), [{ template_id: 'swp' }]);
  assert.deepEqual(rowsForGrants(rows, []), []);
});

test('metricTemplateIds expands a folder grant to the file id and the source id', () => {
  const templates = [
    { id: 'Production_jobcard', sourceId: 'production-jobcard' },
    { id: 'WHS_SWP', sourceId: 'swp' }
  ];
  assert.equal(metricTemplateIds({ templates: ['*'] }, templates), null);
  assert.deepEqual(metricTemplateIds({ templates: ['Production'] }, templates), [
    'production-jobcard',
    'Production_jobcard'
  ]);
  assert.deepEqual(metricTemplateIds({ templates: [] }, templates), []);
});

test('pieSlices draws one full slice as a circle', () => {
  const one = pieSlices([{ label: 'SWP', count: 4 }]);
  assert.equal(one.length, 1);
  assert.equal(one[0].circle, true);
  assert.equal(one[0].d, '');
  const two = pieSlices([
    { label: 'SWP', count: 1 },
    { label: 'Accounts', count: 1 }
  ]);
  assert.equal(two.length, 2);
  assert.equal(two[0].circle, false);
  assert.equal(two[0].d.includes('A '), true);
  assert.equal(two[1].d.includes('A '), true);
  assert.deepEqual(pieSlices([{ label: 'None', count: 0 }]), []);
});
