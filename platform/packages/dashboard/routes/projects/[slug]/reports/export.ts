// Download proxy for custom report results: `GET /projects/:slug/reports/export
// ?report=<id>&run=<id|latest>&format=csv|json`. It forwards the user's session to
// the API's run export and always answers as an attachment with nosniff, so a
// result cell can never render as a page of this dashboard.
import { defineHandler } from 'void';
import { fetchApi, getApiErrorMessage } from '../../../../lib/api.ts';
import { findProject } from '../../../../lib/projects.ts';
import { isResourceId } from '../../../../lib/reports.ts';

const SAFE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'private, no-store',
} as const;

function refuse(message: string, status: 400 | 403 | 404 | 409 | 502 | 503) {
  return new Response(message, {
    status,
    headers: { ...SAFE_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

/** The API's file name, or a fixed one when its header is missing. */
function disposition(upstream: string | null, format: 'csv' | 'json'): string {
  return upstream?.startsWith('attachment;') ? upstream : `attachment; filename="report.${format}"`;
}

export const GET = defineHandler(async (context) => {
  const slug = context.req.param('slug') ?? '';
  const reportId = context.req.query('report') ?? '';
  const run = context.req.query('run') ?? '';
  const format = context.req.query('format');
  if (
    !isResourceId(reportId) ||
    (run !== 'latest' && !isResourceId(run)) ||
    (format !== 'csv' && format !== 'json')
  ) {
    return refuse('Choose a report run and a format (csv or json).', 400);
  }
  let project;
  try {
    project = await findProject(context, slug);
  } catch {
    return refuse('The service is temporarily unavailable. Try again shortly.', 503);
  }
  if (!project) {
    return refuse('This project does not exist, or you are not a member of it.', 404);
  }
  const path = `/projects/${encodeURIComponent(project.id)}/reports/${encodeURIComponent(reportId)}/runs/${encodeURIComponent(run)}?format=${format}`;
  let response: Response;
  try {
    response = await fetchApi(context, path, {
      headers: { Accept: format === 'csv' ? 'text/csv' : 'application/json' },
    });
  } catch {
    return refuse('The service is temporarily unavailable. Try again shortly.', 503);
  }
  if (!response.ok) {
    const status = response.status;
    return refuse(
      await getApiErrorMessage(response),
      status === 400 || status === 403 || status === 404 || status === 409 ? status : 502,
    );
  }
  return new Response(response.body, {
    status: 200,
    headers: {
      ...SAFE_HEADERS,
      'Content-Type':
        format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8',
      'Content-Disposition': disposition(response.headers.get('content-disposition'), format),
    },
  });
});
