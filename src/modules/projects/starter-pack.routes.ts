import { Router, type Request } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../../config/env';
import { createRequireActiveAccount, createRequireAuth } from '../../middleware/authenticate';
import { validate } from '../../middleware/validation';
import { AppError } from '../../utils/errors';
import { sendSuccess } from '../../utils/http';
import { createStarterPackService } from './starter-pack.service';

const paramsSchema = z.object({
  workspaceId: z.string().uuid(),
  projectId: z.string().uuid(),
});

function userId(req: Request): string {
  if (!req.auth) throw new AppError(401, 'AUTHENTICATION_REQUIRED', 'You must be signed in to continue');
  return req.auth.userId;
}

function ctx(req: Request) {
  return { ip: req.ip, userAgent: req.header('user-agent') };
}

export function createStarterPackRouter({
  config,
  service = createStarterPackService(),
}: {
  config: AppConfig;
  service?: ReturnType<typeof createStarterPackService>;
}): Router {
  const router = Router({ mergeParams: true });
  const auth = createRequireAuth(config);
  const active = createRequireActiveAccount();

  router.post(
    '/operations',
    auth,
    active,
    validate({ params: paramsSchema }),
    async (req, res) => {
      const { workspaceId, projectId } = req.validated!.params as {
        workspaceId: string;
        projectId: string;
      };
      const result = await service.applyOperationsPack(
        { userId: userId(req), workspaceId, projectId },
        ctx(req),
      );
      sendSuccess(res, result, 200);
    },
  );

  return router;
}
