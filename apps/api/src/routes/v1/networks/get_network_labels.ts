import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import z, { NetworkLabelsParams, NetworkLabelsResponse, ProblemOrLegacyResponse, ProblemResponse } from '@dpg/schemas';
import { getNetworkLabels, pickLocale } from '@/network_labels';
import { sendProblem } from '@/utils/problem';

type LabelsRequest = FastifyRequest<{ Params: NetworkLabelsParams }>;

/** Labels change only on a config deploy; five minutes bounds how long a fix takes to reach browsers. */
const CACHE_CONTROL = 'public, max-age=300';

/**
 * GET /api/v1/networks/{network_id}/labels (signals-dpg#809): network text in the `Accept-Language` language, else English.
 * Public: labels hold no personal data.
 */
export const get_network_labels: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    method: 'GET',
    url: '/:network_id/labels',
    config: { rbac: { access: 'public' } },
    schema: {
      operationId: 'getNetworkLabels',
      tags: ['network'],
      summary: "Read a network's labels in the caller's language",
      security: [],
      params: NetworkLabelsParams,
      response: {
        200: NetworkLabelsResponse,
        304: z.null().describe('Not modified: the If-None-Match ETag is current.'),
        400: ProblemOrLegacyResponse,
        404: ProblemResponse,
      },
    },
    handler: getLabelsHandler,
  });
};

/** Adds `name` to a `Vary` value, keeping what CORS already put there (`Origin`). */
function withVary(current: ReturnType<FastifyReply['getHeader']>, name: string): string {
  const names = (Array.isArray(current) ? current.join(',') : String(current ?? ''))
    .split(',')
    .map((n) => n.trim())
    .filter(Boolean);
  return names.some((n) => n === '*' || n.toLowerCase() === name.toLowerCase()) ? names.join(', ') : [...names, name].join(', ');
}

/** `If-None-Match` names this ETag (a list, weak or `*` included). */
function matchesEtag(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  if (ifNoneMatch.trim() === '*') return true;
  return ifNoneMatch.split(',').some((tag) => tag.trim().replace(/^W\//, '') === etag);
}

async function getLabelsHandler(request: LabelsRequest, reply: FastifyReply) {
  const { network_id } = request.params;
  const sets = (await getNetworkLabels()).get(network_id);
  if (!sets) {
    return sendProblem(request, reply, 404, 'NETWORK_NOT_FOUND', `This instance does not serve the network "${network_id}".`);
  }
  const locale = pickLocale(request.headers['accept-language'], new Set(sets.keys()));
  const set = sets.get(locale);
  if (!set) {
    return sendProblem(request, reply, 404, 'NETWORK_NOT_FOUND', `No labels for the network "${network_id}".`);
  }
  reply
    .header('content-language', locale)
    .header('vary', withVary(reply.getHeader('vary'), 'Accept-Language'))
    .header('etag', set.etag)
    .header('cache-control', CACHE_CONTROL);
  if (matchesEtag(request.headers['if-none-match'], set.etag)) return reply.code(304).send();
  return reply.code(200).send({ network_id, locale, labels: set.labels });
}
