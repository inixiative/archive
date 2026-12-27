import { z } from 'zod';
import { digest } from './index';

/**
 * The instruction files Archive keeps, by Claude Code's own type: a person's `CLAUDE.md` and a
 * folder's. Memory files and `CLAUDE.local.md` are never read, and a type Claude Code adds later
 * stays out until it is named here.
 */
export const INSTRUCTION_TYPES = ['User', 'Project'] as const;

/** One instruction file as a session was given it. */
export const instructionFileSchema = z.strictObject({
  type: z.enum(INSTRUCTION_TYPES),
  path: z.string().min(1).max(4096),
  text: z.string().max(2_000_000),
  /** By the log's own record. A file that changes during a session is given again. */
  givenAt: z.number().int().nonnegative(),
});
export type InstructionFile = z.infer<typeof instructionFileSchema>;
/** What a session's list holds of a file: never the text, only the hash of its scrubbed version. */
export type InstructionVersion = Omit<InstructionFile, 'text'> & { hash: string };

/**
 * What a record gives: the files a session starts with (`instructions`), or a deeper folder's file,
 * given when the session first reads there (`nested_memory`).
 */
const givenFiles = (attachment: any): any[] => {
  if (attachment?.type === 'instructions' && Array.isArray(attachment.files))
    return attachment.files;
  if (attachment?.type === 'nested_memory') return [attachment.content];
  return [];
};

/**
 * Adds the instruction files a Claude Code record gives its session. Each record of a resumed or
 * compacted session repeats them; only a version unlike the last one given is added.
 */
export function addInstructions(
  files: InstructionFile[],
  row: { type?: unknown; timestamp?: unknown; attachment?: any },
) {
  if (row.type !== 'attachment') return;
  for (const given of givenFiles(row.attachment)) {
    const file = instructionFileSchema.safeParse({
      type: given?.type,
      path: given?.path,
      text: given?.content,
      givenAt: Date.parse(String(row.timestamp)),
    }).data;
    if (!file) continue;
    const last = files.findLast(({ type, path }) => type === file.type && path === file.path);
    if (last?.text !== file.text) files.push(file);
  }
}

/** What a session's list was made from: a collector sends the files again only when it changes. */
export const instructionsKey = (files: InstructionFile[]) => digest(JSON.stringify(files));
