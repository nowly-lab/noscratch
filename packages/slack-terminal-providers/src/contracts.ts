import { z } from 'zod';

export const selectionSchema = z.strictObject({
  conversationId: z.string().min(1).max(200),
  threadId: z.string().min(1).max(200),
  messageId: z.string().min(1).max(200),
});
export const targetSchema = selectionSchema
  .extend({
    provider: z.enum(['slack', 'chatwork', 'gmail', 'x', 'teams']),
    workspaceId: z.string().min(1),
    accountId: z.string().min(1),
  })
  .strict();
export const readSchema = z.strictObject({
  target: targetSchema,
  limit: z.number().int().min(1).max(1000).default(100),
  cursor: z.string().max(4096).optional(),
});
export const messageSchema = z.object({
  ts: z.string(),
  text: z.string().max(16000),
  user: z.string().optional(),
  thread_ts: z.string().optional(),
});
export const outputSchema = z.object({
  messages: z.array(messageSchema),
  has_more: z.boolean(),
  response_metadata: z.object({ next_cursor: z.string() }),
  completeness: z.enum(['partial', 'complete']),
  attachments: z.literal('unsupported'),
});
export const sendSchema = z.strictObject({ target: targetSchema, text: z.string().min(1).max(40000) });
export const FILES_MAX = 10;
export const FILES_MAX_BYTES = 25 * 1024 * 1024;
// Files the user confirmed in the Mac app; data is base64. The page checks size and
// SHA-256 again before anything is uploaded.
export const fileSchema = z.strictObject({
  name: z.string().min(1).max(255),
  size: z.number().int().positive().max(FILES_MAX_BYTES),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  data: z.string().min(1),
});
export const sendFilesSchema = z.strictObject({ target: targetSchema, text: z.string().max(40000), files: z.array(fileSchema).min(1).max(FILES_MAX) });
export const readySchema = z.strictObject({ ready: z.literal(true) });
export const sentSchema = z.strictObject({ messageId: z.string().min(1) });
export type SendFiles = z.infer<typeof sendFilesSchema>;
export type Send = z.infer<typeof sendSchema>;
export type Sent = z.infer<typeof sentSchema>;
export type Selection = z.infer<typeof selectionSchema>;
export type Target = z.infer<typeof targetSchema>;
export type Read = z.infer<typeof readSchema>;
export type Output = z.infer<typeof outputSchema>;
export function assertTarget(actual: Target, expected: Target) {
  if (Object.keys(targetSchema.shape).some((key) => actual[key as keyof Target] !== expected[key as keyof Target]))
    throw Error('TARGET_MISMATCH');
}
export function makePlugin(
  name: Exclude<Target['provider'], 'x'>,
  urlPatterns: string[],
  probe: (selection: Selection) => Promise<Target>,
  read: (input: Read) => Promise<Output>,
  send?: (input: Send, context: ToolContext) => Promise<Sent>,
  files?: { send: (input: SendFiles, context: ToolContext) => Promise<Sent>; ready: (input: Read) => Promise<{ ready: true }> },
) {
  return {
    name, displayName: name, urlPatterns,
    tools: [
      defineTool({
        name: 'inspect_context',
        description: 'Resolve signed-in account and selected target on this exact tab. Internal capture probe.',
        input: selectionSchema,
        output: targetSchema,
        handle: probe,
      }),
      defineTool({
        name: name === 'slack' ? 'read_thread' : 'read_messages',
        description: 'Read only the bound target. Attachment contents are unavailable.',
        input: readSchema,
        output: outputSchema,
        handle: read,
      }),
      ...(send
        ? [
            defineTool({
              name: 'send_message',
              description: 'Mutation: send one reply to the bound thread. Requires runtime mutation ledger.',
              input: sendSchema,
              output: sentSchema,
              handle: send,
            }),
          ]
        : []),
      ...(files
        ? [
            defineTool({
              name: 'files_ready',
              description: 'Internal: answers only when this extension can send files to the bound thread.',
              input: readSchema,
              output: readySchema,
              handle: files.ready,
            }),
            defineTool({
              name: 'send_files',
              description: 'Mutation: send files the user confirmed, with optional text, as one reply to the bound thread. Requires runtime mutation ledger.',
              input: sendFilesSchema,
              output: sentSchema,
              handle: files.send,
            }),
          ]
        : []),
    ],
  };
}
// expiresAt is when the Mac app stops waiting for this call (epoch ms, same machine).
export type ToolContext = { expiresAt?: number };
export function defineTool<I extends z.ZodType, O extends z.ZodType>(tool: {
  name: string; description: string; input: I; output: O;
  handle: (input: z.output<I>, context: ToolContext) => Promise<z.input<O>>;
}) {
  return { ...tool, async execute(raw: z.infer<ReturnType<typeof z.json>>, context: ToolContext = {}) {
    return z.json().parse(tool.output.parse(await tool.handle(tool.input.parse(raw), context)));
  }};
}
