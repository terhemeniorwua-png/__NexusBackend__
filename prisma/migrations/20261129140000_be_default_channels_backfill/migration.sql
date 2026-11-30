-- BE default channels: backfill migration
--
-- For every non-deleted workspace, ensure the two system channels exist
-- (#announcement and #general) and that every current active workspace member
-- belongs to both.
--
-- Idempotent: ON CONFLICT DO NOTHING on both Channel and ChannelMembership
-- inserts, so running this migration twice (or on a database that already has
-- the channels) produces no duplicates and no errors.
--
-- Safe constraints respected:
--   • Channel @@unique([workspaceId, systemKey])  → ON CONFLICT (workspaceId, systemKey)
--   • ChannelMembership @@unique([channelId, userId]) → ON CONFLICT (channelId, userId)
--
-- Channel.createdById is set to the workspace owner (ownerId), which is always
-- a valid User row for every workspace.

-- ----------------------------------------------------------------
-- Step 1: Create #announcement (systemKey=ANNOUNCEMENT, postPolicy=MANAGERS_ONLY)
--         for every non-deleted workspace that does not already have one.
-- ----------------------------------------------------------------
INSERT INTO "Channel" (
  id,
  "workspaceId",
  type,
  name,
  description,
  "createdById",
  "isDefault",
  "isSystem",
  "systemKey",
  "postPolicy",
  visibility,
  "createdAt",
  "updatedAt"
)
SELECT
  gen_random_uuid(),
  w.id,
  'WORKSPACE'::"ChannelType",
  'announcement',
  'Workspace announcements. Everyone can read; only managers can post.',
  w."ownerId",
  true,
  true,
  'ANNOUNCEMENT',
  'MANAGERS_ONLY'::"ChannelPostPolicy",
  'PUBLIC'::"ChannelVisibility",
  now(),
  now()
FROM "Workspace" w
WHERE w."deletedAt" IS NULL
ON CONFLICT ("workspaceId", "systemKey") DO NOTHING;

-- ----------------------------------------------------------------
-- Step 2: Create #general (systemKey=GENERAL, postPolicy=ALL_MEMBERS)
--         for every non-deleted workspace that does not already have one.
-- ----------------------------------------------------------------
INSERT INTO "Channel" (
  id,
  "workspaceId",
  type,
  name,
  description,
  "createdById",
  "isDefault",
  "isSystem",
  "systemKey",
  "postPolicy",
  visibility,
  "createdAt",
  "updatedAt"
)
SELECT
  gen_random_uuid(),
  w.id,
  'WORKSPACE'::"ChannelType",
  'general',
  'General chat for everyone in the workspace.',
  w."ownerId",
  true,
  true,
  'GENERAL',
  'ALL_MEMBERS'::"ChannelPostPolicy",
  'PUBLIC'::"ChannelVisibility",
  now(),
  now()
FROM "Workspace" w
WHERE w."deletedAt" IS NULL
ON CONFLICT ("workspaceId", "systemKey") DO NOTHING;

-- ----------------------------------------------------------------
-- Step 3: Add every active workspace member to both system channels.
--         ON CONFLICT DO NOTHING makes this fully idempotent.
-- ----------------------------------------------------------------
INSERT INTO "ChannelMembership" (
  id,
  "channelId",
  "userId",
  role,
  "createdAt",
  "updatedAt"
)
SELECT
  gen_random_uuid(),
  c.id,
  wm."userId",
  'MEMBER'::"ChannelRole",
  now(),
  now()
FROM "WorkspaceMembership" wm
JOIN "Channel" c
  ON c."workspaceId" = wm."workspaceId"
 AND c."isSystem" = true
 AND c."deletedAt" IS NULL
WHERE wm.status = 'ACTIVE'
ON CONFLICT ("channelId", "userId") DO NOTHING;
