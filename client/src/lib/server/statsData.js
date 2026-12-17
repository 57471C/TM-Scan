import { metricTemplateIds, metricsLogText, pieSlices, summarizeMetrics } from '$lib/metrics.js';
import { backfillOnce, ensureSchema, loadRows, readFolderSnapshots } from '$lib/server/metrics.js';
import { metricFolders, metricTemplateCatalog } from '$lib/server/share.js';
import { activeShare } from '$lib/server/shareConfig.js';

/**
 * @param {string | null | undefined} templateId
 * @param {{ id?: string, sourceId?: string, name?: string }[]} templates
 */
function labelFor(templateId, templates) {
  if (!templateId) return 'Unmatched';
  const found = templates.find((template) => template.sourceId === templateId || template.id === templateId);
  return found?.name || templateId;
}

function unavailable() {
  return {
    unavailable: true,
    message: 'Stats are unavailable.',
    noGrants: false,
    processed: [],
    queues: [],
    pie: [],
    durations: [],
    points: [],
    perMinute: 0,
    generatedAt: '',
    templates: []
  };
}

/**
 * Stats payload for one signed-in user. A database failure is the unavailable payload.
 * @param {{ templates?: string[], is_admin?: boolean }} user
 */
export async function statsForUser(user) {
  try {
    const share = await activeShare();
    const templates = await metricTemplateCatalog(share);
    const ids = metricTemplateIds(user, templates);
    await ensureSchema();
    await backfillOnce(async () => readFolderSnapshots(await metricFolders(share)));
    const rows = await loadRows(ids);
    const now = new Date();
    const summary = summarizeMetrics(rows, now);
    const mix = summary.mix.map((item) => ({
      label: labelFor(item.templateId, templates),
      count: item.count
    }));
    const maxDuration = Math.max(1, ...summary.durations.map((bucket) => bucket.count));
    return {
      unavailable: false,
      message: '',
      noGrants: Array.isArray(ids) && ids.length === 0,
      processed: [
        { id: 'h24', label: 'Last 24 hours', count: summary.processed.h24 },
        { id: 'd7', label: 'Last 7 days', count: summary.processed.d7 },
        { id: 'd30', label: 'Last 30 days', count: summary.processed.d30 }
      ],
      queues: [
        { id: 'intake', label: 'Intake', count: summary.queues.intake },
        { id: 'review', label: 'Review', count: summary.queues.review },
        { id: 'processed', label: 'Processed', count: summary.queues.processed },
        { id: 'exceptions', label: 'Exceptions', count: summary.queues.exceptions }
      ],
      pie: pieSlices(mix),
      durations: summary.durations.map((bucket) => ({
        id: bucket.id,
        label: bucket.label,
        count: bucket.count,
        percent: Math.round((bucket.count / maxDuration) * 100)
      })),
      points: summary.points,
      perMinute: summary.perMinute,
      generatedAt: now.toISOString(),
      templates: summary.templates.map((item) => ({
        label: labelFor(item.templateId, templates),
        total: item.total,
        success: item.success,
        review: item.review,
        exceptions: item.exceptions,
        successRate: item.successRate,
        exceptionRate: item.exceptionRate
      }))
    };
  } catch (cause) {
    console.error('metrics', metricsLogText(cause));
    return unavailable();
  }
}
