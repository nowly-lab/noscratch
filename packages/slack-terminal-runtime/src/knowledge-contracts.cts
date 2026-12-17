import { z } from "zod";
// Knowledge: what the user keeps from a message, written with a knowledge LLM from the message's
// bookmark and saved on 「保存」 in the Mac app. The index lists every entry; each entry's full text is its own detail file.
export const KNOWLEDGE_TEXT_LIMIT = 32000;
export const KNOWLEDGE_ENTRY_LIMIT = 2000;
// readPrivate refuses larger files, so the index never grows past it.
export const KNOWLEDGE_INDEX_BYTES = 1024 * 1024;
export const KNOWLEDGE_TITLE_LIMIT = 80;
export const KNOWLEDGE_SUMMARY_LIMIT = 160;
export const KNOWLEDGE_SOURCE_TITLE_LIMIT = 200;
export const KnowledgeProvider = z.enum(["slack", "chatwork", "gmail", "x", "teams"]);
export type KnowledgeProvider = z.infer<typeof KnowledgeProvider>;
// The same id a reply folder uses (Slack team, Chatwork CW<room>, GM/XA/TM account hashes).
// Formats overlap across providers, so an id isolates only together with its provider.
export const KnowledgeWorkspaceId = z.string().regex(/^[A-Z][A-Z0-9]{1,63}$/);
export const KnowledgeScope = z.strictObject({ provider: KnowledgeProvider, workspaceId: KnowledgeWorkspaceId });
export type KnowledgeScope = z.infer<typeof KnowledgeScope>;
const SourceUrl = z.string().max(2048).refine(value => {
  try { return new URL(value).protocol === "https:"; } catch { return false; }
}, "https URL required");
export const KnowledgeDraft = z.strictObject({
  provider: KnowledgeProvider,
  // Read from the page when saving; null when the page did not show it.
  workspaceId: KnowledgeWorkspaceId.nullable(),
  text: z.string().max(KNOWLEDGE_TEXT_LIMIT).refine(value => value.trim().length > 0, "text required"),
  sourceUrl: SourceUrl,
  sourceTitle: z.string().max(KNOWLEDGE_SOURCE_TITLE_LIMIT),
});
export type KnowledgeDraft = z.infer<typeof KnowledgeDraft>;
// Where a knowledge LLM's entry comes from: the page the bookmark was pressed on.
export const KnowledgeSource = z.strictObject({ sourceUrl: SourceUrl, sourceTitle: z.string().max(KNOWLEDGE_SOURCE_TITLE_LIMIT) });
export type KnowledgeSource = z.infer<typeof KnowledgeSource>;
// What the bookmark sends: the message text (or the part selected in it) and its page.
export const KnowledgeStart = KnowledgeSource.extend({
  excerpt: z.string().max(KNOWLEDGE_TEXT_LIMIT).refine(value => value.trim().length > 0, "excerpt required"),
});
export type KnowledgeStart = z.infer<typeof KnowledgeStart>;
// The knowledge LLM's only saving tool; its call waits for 「保存」 in the Mac app.
export const KNOWLEDGE_SAVE_TOOL = "knowledge__save";
export const KnowledgeIndexEntry = z.strictObject({
  id: z.uuid(),
  title: z.string().min(1).max(KNOWLEDGE_TITLE_LIMIT),
  summary: z.string().max(KNOWLEDGE_SUMMARY_LIMIT),
  provider: KnowledgeProvider,
  workspaceId: KnowledgeWorkspaceId.nullable(),
  sourceUrl: SourceUrl,
  sourceTitle: z.string().max(KNOWLEDGE_SOURCE_TITLE_LIMIT),
  savedAt: z.number().int().nonnegative(),
  chars: z.number().int().positive(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  file: z.string().regex(/^entries\/[0-9a-f-]{36}\.md$/),
});
export type KnowledgeIndexEntry = z.infer<typeof KnowledgeIndexEntry>;
export const KnowledgeIndex = z.strictObject({ version: z.literal(1), entries: z.array(KnowledgeIndexEntry).max(KNOWLEDGE_ENTRY_LIMIT) });
export type KnowledgeIndex = z.infer<typeof KnowledgeIndex>;
export const KnowledgeEntry = KnowledgeIndexEntry.extend({ text: z.string() });
export type KnowledgeEntry = z.infer<typeof KnowledgeEntry>;
export const KnowledgeSearch = z.strictObject({
  query: z.string().max(200).optional(),
  limit: z.number().int().min(1).max(KNOWLEDGE_ENTRY_LIMIT).optional(),
  scope: KnowledgeScope.optional(),
});
export type KnowledgeSearch = z.infer<typeof KnowledgeSearch>;
