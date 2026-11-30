import { Router, type Request } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../../config/env';
import { createRequireActiveAccount, createRequireAuth } from '../../middleware/authenticate';
import { validate } from '../../middleware/validation';
import { AppError } from '../../utils/errors';
import { sendSuccess } from '../../utils/http';
import { logger } from '../../utils/logger';
import {
  buildSlackMemberAuthorizeUrl,
  exchangeSlackMemberCode,
  slackMemberCallbackQuerySchema,
  slackMemberResultUrl,
  verifySlackMemberState,
} from './slack.oauth';
import { createSlackMemberService } from './slack-member.service';

const workspaceParamsSchema = z.object({ workspaceId: z.string().uuid() });

function userId(req: Request): string {
  if (!req.auth) throw new AppError(401, 'AUTHENTICATION_REQUIRED', 'Sign in');
  return req.auth.userId;
}

export interface SlackMemberRouterOptions {
  config: AppConfig;
  service?: ReturnType<typeof createSlackMemberService>;
}

export function createSlackMemberRouter({
  config,
  service = createSlackMemberService(),
}: SlackMemberRouterOptions): Router {
  const router = Router({ mergeParams: true });
  const requireAuth = createRequireAuth(config);
  const requireActive = createRequireActiveAccount();

  router.get(
    '/me',
    requireAuth,
    requireActive,
    validate({ params: workspaceParamsSchema }),
    async (req, res) => {
      const { workspaceId } = req.validated!.params as { workspaceId: string };
      sendSuccess(res, await service.status({ userId: userId(req), workspaceId }));
    },
  );

  router.post(
    '/me/connect',
    requireAuth,
    requireActive,
    validate({ params: workspaceParamsSchema }),
    async (req, res) => {
      const { workspaceId } = req.validated!.params as { workspaceId: string };
      const uid = userId(req);
      await service.assertCanConnect({ userId: uid, workspaceId });
      sendSuccess(res, { url: await buildSlackMemberAuthorizeUrl({ userId: uid, workspaceId }) });
    },
  );

  router.delete(
    '/me',
    requireAuth,
    requireActive,
    validate({ params: workspaceParamsSchema }),
    async (req, res) => {
      const { workspaceId } = req.validated!.params as { workspaceId: string };
      sendSuccess(res, await service.unlink({ userId: userId(req), workspaceId }));
    },
  );

  // Public callback: identity and workspace come from signed, single-use state.
  // Mounted at a workspace-scoped path as specified; the Slack redirect URI is
  // a fixed path that is also handled by the integrations router.
  router.get('/me/callback', async (req, res) => {
    const done = (status: Parameters<typeof slackMemberResultUrl>[0]) =>
      res.redirect(302, slackMemberResultUrl(status));
    const parsed = slackMemberCallbackQuerySchema.safeParse(req.query);
    if (!parsed.success) return done('failure');
    const { code, state, error } = parsed.data;
    if (error) return done('cancelled');
    if (!code) return done('failure');
    try {
      const claims = await verifySlackMemberState(state);
      // If mounted under workspace params, ensure URL workspace matches state.
      const paramWorkspaceId = (req.params as { workspaceId?: string }).workspaceId;
      if (paramWorkspaceId && paramWorkspaceId !== claims.workspaceId) {
        return done('failure');
      }
      const identity = await exchangeSlackMemberCode(code);
      await service.link({
        userId: claims.userId,
        workspaceId: claims.workspaceId,
        ...identity,
      });
      return done('connected');
    } catch (err) {
      if (err instanceof AppError) {
        if (err.code === 'SLACK_TEAM_MISMATCH') return done('wrong_team');
        if (err.code === 'SLACK_WORKSPACE_NOT_CONNECTED') return done('workspace_not_connected');
      }
      logger.warn(
        `slack_member_oauth_failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return done('failure');
    }
  });

  return router;
}
