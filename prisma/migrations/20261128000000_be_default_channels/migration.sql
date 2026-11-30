-- BE: default channels (announcement + general), system flag, visibility
CREATE TYPE "ChannelVisibility" AS ENUM ('PUBLIC', 'SELECTED');

ALTER TABLE "Channel" ADD COLUMN "isSystem" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Channel" ADD COLUMN "visibility" "ChannelVisibility" NOT NULL DEFAULT 'PUBLIC';

-- Backfill: any channel already marked default is a system channel.
UPDATE "Channel" SET "isSystem" = true WHERE "isDefault" = true;

-- Backfill: unify the legacy plural systemKey to the spec's singular form.
UPDATE "Channel" SET "systemKey" = 'ANNOUNCEMENT' WHERE "systemKey" = 'ANNOUNCEMENTS';

-- Backfill: the legacy announcement channel was managers-only; make sure
-- adopted channels keep the protected policy.
UPDATE "Channel" SET "postPolicy" = 'MANAGERS_ONLY' WHERE "systemKey" = 'ANNOUNCEMENT';
UPDATE "Channel" SET "postPolicy" = 'ALL_MEMBERS' WHERE "systemKey" = 'GENERAL';
