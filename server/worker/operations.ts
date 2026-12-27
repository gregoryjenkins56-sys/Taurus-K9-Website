import { HttpError, requireStaff } from './auth.ts';
import type { Env, Identity } from './auth.ts';

const trainingPipeline = '2063582956';
const salesPipeline = 'default';
const groups = {
  intake: ['3262765808', '3262760635'],
  training: ['3262760636', '3262760637', '3262760638'],
  ready: ['3262760639']
} as const;
const leadStages = ['appointmentscheduled', 'qualifiedtobuy', 'presentationscheduled'];
const stageNames: Record<string, string> = {
  '3262765808': 'Intake & Onboarding',
  '3262760635': 'Dog Checked In',
  '3262760636': 'Active Training',
  '3262760637': 'Mid-Program Review',
  '3262760638': 'Final Week / Proofing',
  '3262760639': 'Graduation / Handoff Session',
  appointmentscheduled: 'New Inquiry',
  qualifiedtobuy: 'Contacted',
  presentationscheduled: 'Meeting Scheduled'
};

interface HubspotDeal { id: string; properties: { dealname?: string; dealstage?: string; hs_lastmodifieddate?: string } }

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

async function searchDeals(token: string, pipeline: string, stages: string[]) {
  const response = await fetch('https://api.hubapi.com/crm/v3/objects/deals/search', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      filterGroups: [{ filters: [
        { propertyName: 'pipeline', operator: 'EQ', value: pipeline },
        { propertyName: 'dealstage', operator: 'IN', values: stages }
      ] }],
      properties: ['dealname', 'dealstage', 'hs_lastmodifieddate'],
      sorts: [{ propertyName: 'hs_lastmodifieddate', direction: 'DESCENDING' }],
      limit: 100
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) {
    await response.body?.cancel();
    console.error('hubspot_operations_failed', { status: response.status });
    if (response.status === 401 || response.status === 403) throw new HttpError(502, 'HubSpot did not allow reading deals. Check the HubSpot access token permissions.');
    throw new HttpError(502, 'HubSpot could not be reached. Please try again later.');
  }
  const body = await response.json() as { total?: number; results?: HubspotDeal[] };
  const deals = (body.results ?? []).map(deal => ({
    id: String(deal.id),
    name: (deal.properties.dealname || 'Untitled deal').slice(0, 120),
    stageId: deal.properties.dealstage ?? '',
    stage: stageNames[deal.properties.dealstage ?? ''] ?? 'Other',
    updatedAt: deal.properties.hs_lastmodifieddate ?? null
  }));
  return { deals, truncated: (body.total ?? deals.length) > deals.length };
}

export async function operationsRoutes(request: Request, env: Env, path: string, identity: Identity): Promise<Response | null> {
  if (path !== '/api/admin/operations') return null;
  requireStaff(identity, true);
  if (request.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
  const token = env.HUBSPOT_ACCESS_TOKEN?.trim();
  if (!token) throw new HttpError(503, 'HubSpot is not connected. Add the HubSpot access token first.');
  const [training, leads] = await Promise.all([
    searchDeals(token, trainingPipeline, [...groups.intake, ...groups.training, ...groups.ready]),
    searchDeals(token, salesPipeline, leadStages)
  ]);
  const pick = (ids: readonly string[]) => training.deals.filter(deal => ids.includes(deal.stageId));
  return json({
    pipeline: { intake: pick(groups.intake), training: pick(groups.training), ready: pick(groups.ready) },
    pipelineTruncated: training.truncated,
    leads: leads.deals,
    leadsTruncated: leads.truncated,
    fetchedAt: new Date().toISOString()
  });
}
