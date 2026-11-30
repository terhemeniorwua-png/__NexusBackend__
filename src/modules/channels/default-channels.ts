import type { Prisma } from '@prisma/client';

type Db = Prisma.TransactionClient;

export const DEFAULT_CHANNELS = [
  {
    systemKey: 'ANNOUNCEMENT',
    name: 'announcement',
    description: 'Workspace announcements. Everyone can read; only managers can post.',
    postPolicy: 'MANAGERS_ONLY' as const,
  },
  {
    systemKey: 'GENERAL',
    name: 'general',
    description: 'General chat for everyone in the workspace.',
    postPolicy: 'ALL_MEMBERS' as const,
  },
] as const;

/**
 * Idempotent. Creates the default system channels (announcement + general), or
 * adopts an existing channel of the same name so the per-workspace name
 * uniqueness index is never violated.
 *
 * Both channels are marked isDefault=true and isSystem=true.
 */
export async function ensureDefaultChannels(db: Db, workspaceId: string, createdById: string): Promise<void> {
  for (const def of DEFAULT_CHANNELS) {
    const byKey = await db.channel.findUnique({
      where: { workspaceId_systemKey: { workspaceId, systemKey: def.systemKey } },
      select: { id: true },
    });
    if (byKey) {
      // Already exists; ensure isSystem is set (backfill guard).
      await db.channel.update({
        where: { id: byKey.id },
        data: { isSystem: true, isDefault: true, postPolicy: def.postPolicy },
      });
      continue;
    }

    // Also check legacy key variant (ANNOUNCEMENTS → ANNOUNCEMENT migration guard).
    if (def.systemKey === 'ANNOUNCEMENT') {
      const legacy = await db.channel.findUnique({
        where: { workspaceId_systemKey: { workspaceId, systemKey: 'ANNOUNCEMENTS' } },
        select: { id: true },
      });
      if (legacy) {
        await db.channel.update({
          where: { id: legacy.id },
          data: { systemKey: 'ANNOUNCEMENT', isDefault: true, isSystem: true, postPolicy: def.postPolicy },
        });
        continue;
      }
    }

    const sameName = await db.channel.findFirst({
      where: { workspaceId, name: { equals: def.name, mode: 'insensitive' } },
      select: { id: true, type: true, deletedAt: true },
    });

    if (sameName) {
      if (sameName.type === 'WORKSPACE' && !sameName.deletedAt) {
        await db.channel.update({
          where: { id: sameName.id },
          data: { systemKey: def.systemKey, isDefault: true, isSystem: true, postPolicy: def.postPolicy },
        });
      } else {
        console.warn(
          `default channel "${def.name}" skipped for workspace ${workspaceId}: name held by a ${sameName.deletedAt ? 'deleted' : sameName.type} channel`,
        );
      }
      continue; // an existing channel owns the name; never collide with it
    }

    await db.channel.create({
      data: {
        workspaceId,
        type: 'WORKSPACE',
        name: def.name,
        description: def.description,
        createdById,
        isDefault: true,
        isSystem: true,
        systemKey: def.systemKey,
        postPolicy: def.postPolicy,
      },
    });
  }
}

/**
 * Idempotent. Adds userId to both system channels (ANNOUNCEMENT and GENERAL)
 * for the given workspace if the channels exist. Safe to call inside a
 * transaction or on the main client.
 */
export async function ensureSystemChannelMembership(
  db: Db,
  workspaceId: string,
  userId: string,
): Promise<void> {
  const systemChannels = await db.channel.findMany({
    where: { workspaceId, isSystem: true, deletedAt: null },
    select: { id: true },
  });
  for (const ch of systemChannels) {
    await db.channelMembership.upsert({
      where: { channelId_userId: { channelId: ch.id, userId } },
      create: { channelId: ch.id, userId, role: 'MEMBER' },
      update: {},
    });
  }
}
