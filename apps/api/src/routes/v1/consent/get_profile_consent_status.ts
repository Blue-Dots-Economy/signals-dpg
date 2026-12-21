import z, { ProfileConsentStatusResponseSchema } from '@dpg/schemas';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import { consent_record } from '@api/db/postgres/schema';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import { getWardAge } from '@/services/minor_guardian_repo';
import { isMinor } from '@/services/minor';
import { isMinorProfile } from '@/services/minor_profile';
import { items } from '@dpg/database';

const ProfileStatusQuerySchema = z.object({ network: z.string().min(1) });

type Req = FastifyRequest<{ Querystring: { network: string } }>;

export const get_profile_consent_status: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    url: '/profile-status',
    config: { rbac: { access: 'signed_in' } },
    method: 'GET',
    preHandler: auth_middleware_if_enabled,
    schema: {
      tags: ['consent'],
      querystring: ProfileStatusQuerySchema,
      response: {
        200: ProfileConsentStatusResponseSchema,
      },
    },
    handler: get_profile_consent_status_handler,
  });
};

export const get_profile_consent_status_handler = async (
  request: Req,
  reply: FastifyReply,
) => {
  const userId = request.user?.id;
  if (!userId) {
    return reply.code(401).send({
      error: 'UNAUTHORIZED',
      message: 'Authenticated user is required',
    });
  }

  const { network } = request.query;

  try {
    // A minor's profile (by its subject, or, until moved, by a minor owner)
    // needs guardian-given consent (source='guardian'); the self row
    // create_item writes (source='profile') does not satisfy it. Rows are read
    // by item, not by user: older guardian rows carry the ward's user id.
    const age = await getWardAge(userId);
    const ownerIsMinor = age !== null && isMinor(age);

    const rows = await db
      .select({
        itemId: consent_record.itemId,
        subjectBirthYear: items.subject_birth_year,
        source: consent_record.source,
      })
      .from(consent_record)
      .innerJoin(items, eq(items.item_id, consent_record.itemId))
      .where(
        and(
          eq(items.created_by, userId),
          eq(items.item_network, network),
          eq(consent_record.level, 'item'),
          eq(consent_record.consentCategory, 'profile_creation'),
          eq(consent_record.network, network),
        ),
      );

    const seen = new Set<string>();
    for (const row of rows) {
      if (!row.itemId) continue;
      const needsGuardian = ownerIsMinor || isMinorProfile({ subject_birth_year: row.subjectBirthYear });
      if (needsGuardian && row.source !== 'guardian') continue;
      seen.add(row.itemId);
    }

    return reply.code(200).send({
      consented_item_ids: Array.from(seen),
    });
  } catch (err) {
    request.log.error({ err }, 'profile consent status read failed');
    return reply.code(500).send({
      error: 'CONSENT_READ_FAILED',
      message: 'Failed to read profile consent status.',
    });
  }
};
