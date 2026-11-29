-- Add CREATE_PROJECT to AI action proposal enum (additive).
ALTER TYPE "AiActionType" ADD VALUE IF NOT EXISTS 'CREATE_PROJECT';
