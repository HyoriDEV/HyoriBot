import { authenticateBearer } from '../middleware/auth.js';
import { z } from 'zod';
import { runClassTransferStep } from '../../discord/services/classTransferService.js';
import { SyncWhitelistClassSchema, SyncStaffRoleSchema } from '../schemas/routes.schema.js';
import { roleSyncService } from '../../discord/services/roleSyncService.js';
import { logger } from '../../logger/index.js';

const classes = ['NOBLE', 'PAYSAN', 'PECHEUR', 'MINEUR', 'ERUDIT'];
const classTransferStep = z
  .object({
    operationId: z.string().min(1),
    discordId: z.string().regex(/^\d{17,20}$/),
    fromClass: z.enum(classes).nullable(),
    toClass: z.enum(classes),
    step: z.enum(['roles', ...classes, 'dm']),
  })
  .refine(input => input.fromClass !== input.toClass);

export async function roleRoutes(fastify) {
  fastify.addHook('preHandler', authenticateBearer);
  fastify.post('/roles/class-transfer', async (request, reply) => {
    const parsed = classTransferStep.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ message: 'Passation Discord invalide.' });
    const result = await runClassTransferStep(parsed.data);
    if (!result.success) {
      logger.warn(
        { operationId: parsed.data.operationId, step: parsed.data.step, ...result },
        'Échec de la passation Discord'
      );
    }
    return result;
  });
  fastify.post('/roles/whitelist-class', async (request, reply) => {
    const parseResult = SyncWhitelistClassSchema.safeParse(request.body);
    if (!parseResult.success) {
      logger.warn(
        {
          errors: parseResult.error.format(),
        },
        'Invalid payload for whitelist-class sync'
      );
      return reply.status(400).send({
        success: false,
        statusCode: 400,
        error: 'Bad Request',
        message: 'Invalid request payload',
        details: parseResult.error.flatten(),
      });
    }
    const { discordId, whitelisted, classRole } = parseResult.data;
    const result = await roleSyncService.syncWhitelistAndClass({
      discordId,
      whitelisted,
      classRole,
    });
    if (!result.success) {
      return reply.status(500).send({
        success: false,
        statusCode: 500,
        error: 'Role Synchronization Failed',
        message: result.error || 'Failed to synchronize Whitelist/Class roles',
      });
    }
    return reply.status(200).send(result);
  });
  fastify.post('/roles/staff', async (request, reply) => {
    const parseResult = SyncStaffRoleSchema.safeParse(request.body);
    if (!parseResult.success) {
      logger.warn(
        {
          errors: parseResult.error.format(),
        },
        'Invalid payload for staff role sync'
      );
      return reply.status(400).send({
        success: false,
        statusCode: 400,
        error: 'Bad Request',
        message: 'Invalid request payload',
        details: parseResult.error.flatten(),
      });
    }
    const { discordId, staffRole } = parseResult.data;
    const result = await roleSyncService.syncStaffRole({
      discordId,
      staffRole,
    });
    if (!result.success) {
      return reply.status(500).send({
        success: false,
        statusCode: 500,
        error: 'Staff Role Synchronization Failed',
        message: result.error || 'Failed to synchronize Staff role',
      });
    }
    return reply.status(200).send(result);
  });
}
