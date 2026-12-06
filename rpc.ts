import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const fileLimit = 1000;
const filePaths = z.array(z.string().min(1).max(4096)).max(fileLimit);

const metadata = z.array(z.object({
  path: z.string(),
  size: z.number().int().nonnegative(),
  modified: z.number().finite(),
}));

const messageOriginSchema = z.object({
  seq: z.number().int(),
  date: z.number(),
  role: z.enum(["user", "assistant"]),
});

const fileOriginSchema = messageOriginSchema.extend({
  path: z.string(),
  seqs: z.array(z.number().int()),
});

const attachmentImageSchema = messageOriginSchema.extend({
  name: z.string(),
  url: z.string(),
  seqs: z.array(z.number().int()),
});

const threadLinkSchema = messageOriginSchema.extend({
  url: z.string(),
  title: z.string(),
  count: z.number().int().positive(),
  seqs: z.array(z.number().int()),
});

const shellSchema = z.enum(["posix", "powershell", "cmd"]);
const commandSourceSchema = z.enum(["suggested", "executed"]);
const commandStatusSchema = z.enum(["completed", "error", "interrupted", "pending"]);

const threadCommandSchema = messageOriginSchema.extend({
  code: z.string(),
  language: z.string(),
  shell: shellSchema,
  source: commandSourceSchema,
  exitCode: z.number().int().nullable().optional(),
  status: commandStatusSchema.optional(),
  description: z.string().nullable().optional(),
  index: z.number().int().nonnegative(),
});

export const materialsSnapshotSchema = z.object({
  files: z.array(z.object({ path: z.string(), name: z.string() })),
  root: z.string(),
  truncated: z.boolean(),
  storageError: z.boolean(),
  storageVersion: z.number().int().nonnegative(),
  origins: z.array(fileOriginSchema),
  attachments: z.array(attachmentImageSchema),
  links: z.array(threadLinkSchema),
  commands: z.array(threadCommandSchema),
  messageCount: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  historyTruncated: z.boolean(),
  historyError: z.boolean(),
  messageSeqs: z.array(z.number().int()),
});

export type MaterialsSnapshot = z.infer<typeof materialsSnapshotSchema>;
export type RpcMessageOrigin = z.infer<typeof messageOriginSchema>;
export type RpcFileOrigin = z.infer<typeof fileOriginSchema>;
export type RpcAttachmentImage = z.infer<typeof attachmentImageSchema>;
export type RpcThreadLink = z.infer<typeof threadLinkSchema>;
export type RpcThreadCommand = z.infer<typeof threadCommandSchema>;
export type CommandShell = z.infer<typeof shellSchema>;
export type CommandSource = z.infer<typeof commandSourceSchema>;
export type CommandStatus = z.infer<typeof commandStatusSchema>;

export const materialsRpc = defineRpcContract({
  listMaterials: {
    input: z.object({
      threadId: z.string().min(1),
    }).strict(),
    output: materialsSnapshotSchema,
    tags: ({ threadId }) => [`thread-materials:${threadId}`],
  },
  loadEarlier: {
    input: z.object({
      threadId: z.string().min(1),
      pages: z.number().int().min(1).max(10).optional(),
    }).strict(),
    output: z.object({
      loadedPages: z.number().int().nonnegative(),
      messageCount: z.number().int().nonnegative(),
      hasMore: z.boolean(),
      historyTruncated: z.boolean(),
    }),
  },
  findFileOrigin: {
    input: z.object({
      threadId: z.string().min(1),
      path: z.string().min(1).max(4096),
    }).strict(),
    output: z.object({
      origin: messageOriginSchema.nullable(),
      status: z.enum(["found", "not-found", "limit-reached", "superseded", "error"]),
    }),
  },
  fileMetadata: {
    input: z.object({ threadId: z.string().min(1), paths: filePaths }).strict(),
    output: metadata,
    tags: ({ threadId }) => [`thread-metadata:${threadId}`],
  },
});

export const materialsHostRpc = defineRpcContract({
  statFiles: {
    experimental_retryable: true,
    input: z.object({ root: z.string().min(1), paths: filePaths }).strict(),
    output: metadata,
  },
});
