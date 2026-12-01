import { z } from "zod";
import { CollaborativeQuestionId, type CollaborativeSetSnapshot } from "#lib/mathex/collaborative-set.schemas.js";

export type CoverDetails = Pick<CollaborativeSetSnapshot, "name" | "instructions" | "pdfOptions">;

const storedDrafts = z.array(
  z.object({
    id: z.string(),
    section: z.union([z.literal("details"), CollaborativeQuestionId]),
    before: z.string(),
    after: z.string(),
    sent: z.array(z.object({ id: z.string(), value: z.string() })).optional(),
    recoverable: z.boolean()
  })
);
export type LiveDraft = z.infer<typeof storedDrafts>[number];

function storageKey(sessionToken: string) {
  return `mathex-live-recovery:${sessionToken}`;
}

export function readLiveDrafts(storage: Storage, sessionToken: string): LiveDraft[] {
  const stored = storage.getItem(storageKey(sessionToken));
  if (!stored) return [];
  return storedDrafts.parse(JSON.parse(stored)).map((draft) => ({ ...draft, recoverable: true }));
}

export function writeLiveDrafts(storage: Storage, sessionToken: string, drafts: LiveDraft[]) {
  const key = storageKey(sessionToken);
  if (drafts.length) storage.setItem(key, JSON.stringify(drafts));
  else storage.removeItem(key);
}
