import type { PrismaClient } from '@prisma/client';
import { getPrismaClient } from '../../db/prisma';
import { recordAuditEvent } from '../../services/audit';
import { AppError } from '../../utils/errors';
import { requireWorkspaceAccess, WorkspaceCapability } from '../workspaces/authorization';

type Input = { userId: string; workspaceId: string };

async function activeWorkspaceSlack(prisma: PrismaClient, workspaceId: string) {
  return prisma.integration.findFirst({
    where: { provider: 'SLACK', workspaceId, status: 'ACTIVE', enabled: true },
    orderBy: { createdAt: 'desc' },
    select: { id: true, externalUserId: true, config: true },
  });
}

export function createSlackMemberService(prisma: PrismaClient = getPrismaClient()) {
  async function assertMember(input: Input) {
    return requireWorkspaceAccess(prisma, {
      userId: input.userId,
      workspaceId: input.workspaceId,
      capability: WorkspaceCapability.ViewWorkspace,
    });
  }

  return {
    async status(input: Input) {
      const access = await assertMember(input);
      const [integration, link, linkedCount] = await Promise.all([
        activeWorkspaceSlack(prisma, input.workspaceId),
        prisma.slackUserLink.findUnique({
          where: { workspaceId_userId: { workspaceId: input.workspaceId, userId: input.userId } },
          select: { slackDisplayName: true, slackUserId: true, revokedAt: true, linkedAt: true },
        }),
        access.effectiveRole === 'OWNER' || access.effectiveRole === 'PROJECT_MANAGER'
          ? prisma.slackUserLink.count({
              where: { workspaceId: input.workspaceId, revokedAt: null },
            })
          : Promise.resolve(undefined),
      ]);

      const linked = Boolean(link && !link.revokedAt);
      return {
        workspaceConnected: Boolean(integration),
        linked,
        ...(linked && link?.slackDisplayName ? { slackDisplayName: link.slackDisplayName } : {}),
        ...(linkedCount !== undefined ? { linkedCount } : {}),
      };
    },

    async assertCanConnect(input: Input) {
      await assertMember(input);
      const integration = await activeWorkspaceSlack(prisma, input.workspaceId);
      if (!integration) {
        throw new AppError(
          409,
          'SLACK_WORKSPACE_NOT_CONNECTED',
          'Connect Slack for this workspace before linking your account',
        );
      }
      return integration;
    },

    async link(input: Input & { slackTeamId: string; slackUserId: string; slackDisplayName: string | null }) {
      const integration = await (async () => {
        await assertMember(input);
        const row = await activeWorkspaceSlack(prisma, input.workspaceId);
        if (!row) {
          throw new AppError(
            409,
            'SLACK_WORKSPACE_NOT_CONNECTED',
            'Connect Slack for this workspace before linking your account',
          );
        }
        return row;
      })();
      const connectedTeamId = integration.externalUserId;
      if (!connectedTeamId || connectedTeamId !== input.slackTeamId) {
        throw new AppError(
          409,
          'SLACK_TEAM_MISMATCH',
          'The Slack workspace you signed into does not match this workspace connection',
        );
      }

      await prisma.$transaction(async (tx) => {
        await tx.slackUserLink.upsert({
          where: { workspaceId_userId: { workspaceId: input.workspaceId, userId: input.userId } },
          create: {
            workspaceId: input.workspaceId,
            userId: input.userId,
            slackTeamId: input.slackTeamId,
            slackUserId: input.slackUserId,
            slackDisplayName: input.slackDisplayName,
            linkedAt: new Date(),
            revokedAt: null,
          },
          update: {
            slackTeamId: input.slackTeamId,
            slackUserId: input.slackUserId,
            slackDisplayName: input.slackDisplayName,
            linkedAt: new Date(),
            revokedAt: null,
          },
        });
        await recordAuditEvent(tx, {
          workspaceId: input.workspaceId,
          actorId: input.userId,
          action: 'integration.slack_member_linked',
          targetType: 'SlackUserLink',
          targetId: `${input.workspaceId}:${input.userId}`,
          metadata: {
            slackTeamId: input.slackTeamId,
          },
        });
      });

      return { linked: true };
    },

    async unlink(input: Input) {
      await assertMember(input);
      const existing = await prisma.slackUserLink.findUnique({
        where: { workspaceId_userId: { workspaceId: input.workspaceId, userId: input.userId } },
        select: { id: true },
      });
      if (!existing) {
        return { linked: false };
      }
      await prisma.$transaction(async (tx) => {
        await tx.slackUserLink.delete({
          where: { workspaceId_userId: { workspaceId: input.workspaceId, userId: input.userId } },
        });
        await recordAuditEvent(tx, {
          workspaceId: input.workspaceId,
          actorId: input.userId,
          action: 'integration.slack_member_unlinked',
          targetType: 'SlackUserLink',
          targetId: `${input.workspaceId}:${input.userId}`,
          metadata: {},
        });
      });
      return { linked: false };
    },

    async revokeByWorkspace(workspaceId: string): Promise<number> {
      const result = await prisma.slackUserLink.deleteMany({ where: { workspaceId } });
      return result.count;
    },

    async revokeForUserInWorkspace(userId: string, workspaceId: string): Promise<void> {
      await prisma.slackUserLink.deleteMany({ where: { userId, workspaceId } });
    },
  };
}
