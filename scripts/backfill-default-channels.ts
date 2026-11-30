import { getPrismaClient } from '../src/db/prisma';
import {
  ensureDefaultChannels,
  ensureSystemChannelMembership,
} from '../src/modules/channels/default-channels';

async function main() {
  const prisma = getPrismaClient();
  const workspaces = await prisma.workspace.findMany({
    where: { deletedAt: null },
    select: { id: true, ownerId: true, type: true },
  });
  let ok = 0, skipped = 0, failed = 0;

  for (const w of workspaces) {
    if (String(w.type) === 'PERSONAL') { skipped++; continue; }
    try {
      await prisma.$transaction(
        async (tx) => {
          await ensureDefaultChannels(tx, w.id, w.ownerId);
          // Backfill channel memberships for every active workspace member.
          const members = await tx.workspaceMembership.findMany({
            where: { workspaceId: w.id, status: 'ACTIVE' },
            select: { userId: true },
          });
          for (const m of members) {
            await ensureSystemChannelMembership(tx, w.id, m.userId);
          }
        },
        { timeout: 60000, maxWait: 15000 },
      );
      ok++;
    } catch (e) {
      failed++;
      console.error('failed for workspace', w.id, e instanceof Error ? e.message : e);
    }
  }
  console.log({ total: workspaces.length, ok, skipped, failed });
  await prisma.$disconnect();
}

main();
