// Files a send carries. Only metadata (name, size, SHA-256) is kept until the user presses
// 送信; the bytes are read then, and only if they still match what the user saw.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { errorCode } from './errors.cjs';

export const ATTACHMENT_MAX_FILES = 10;
export const ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024; // total of one send
export type AttachmentSource = 'llm' | 'user';
// Services whose provider can send files now. The others follow in their own releases.
export const attachmentsSupported = (provider: string): boolean => provider === 'slack';
export type PendingAttachment = { attachmentId: string; name: string; path: string; size: number; sha256: string; source: AttachmentSource };
export type AttachmentRefusal = 'NOT_FOUND' | 'NOT_A_FILE' | 'NOT_READABLE' | 'EMPTY_FILE' | 'OUTSIDE_REPLY_FOLDER' | 'HIDDEN_PATH' | 'TOO_LARGE' | 'TOO_MANY';
export type Attachments = {
  // Throws Error(<AttachmentRefusal>). The LLM may name only non-hidden regular files inside
  // the reply folder (a Slack message could ask it to send a secret); the user may choose any
  // absolute path through the Mac app.
  inspect(file: string, source: AttachmentSource, replyFolder: string | null): Promise<PendingAttachment>;
  checkLimits(list: readonly { size: number }[]): AttachmentRefusal | null;
  // Throws Error('ATTACHMENT_CHANGED') when the file is gone or its bytes differ.
  readVerified(item: PendingAttachment): Promise<Buffer>;
};
const refuse = (code: AttachmentRefusal | 'ATTACHMENT_CHANGED'): Error => Error(code);
const digest = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const inside = (folder: string, file: string): boolean => {
  const relative = path.relative(folder, file);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
};
// ENOENT means gone; a permission refusal (EACCES, or EPERM from macOS privacy protection) is unreadable.
const fsRefusal = (error: unknown): AttachmentRefusal => {
  const code = errorCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR' ? 'NOT_FOUND' : code === 'EACCES' || code === 'EPERM' ? 'NOT_READABLE' : 'NOT_A_FILE';
};
const hidden = (folder: string, file: string): boolean => path.relative(folder, file).split(path.sep).some(part => part.startsWith('.'));

export function createAttachments({ newId }: { newId(): string }): Attachments {
  async function resolve(file: string, source: AttachmentSource, replyFolder: string | null): Promise<string> {
    if (source === 'user') {
      if (!path.isAbsolute(file)) throw refuse('NOT_FOUND');
      // The same file reached through a link is the same attachment.
      try { return await fs.promises.realpath(file); }
      catch (error) { throw refuse(fsRefusal(error)); }
    }
    if (!replyFolder) throw refuse('OUTSIDE_REPLY_FOLDER');
    let folder: string;
    try { folder = await fs.promises.realpath(replyFolder); }
    catch { throw refuse('OUTSIDE_REPLY_FOLDER'); }
    const named = path.resolve(folder, file);
    if (!inside(folder, named)) throw refuse('OUTSIDE_REPLY_FOLDER');
    if (hidden(folder, named)) throw refuse('HIDDEN_PATH');
    let real: string;
    try { real = await fs.promises.realpath(named); }
    catch (error) { throw refuse(fsRefusal(error)); }
    // A link inside the folder may still point out of it or into a hidden path.
    if (!inside(folder, real)) throw refuse('OUTSIDE_REPLY_FOLDER');
    if (hidden(folder, real)) throw refuse('HIDDEN_PATH');
    return real;
  }
  return {
    async inspect(file, source, replyFolder) {
      const real = await resolve(file, source, replyFolder);
      let stat: fs.Stats;
      try { stat = await fs.promises.stat(real); }
      catch (error) { throw refuse(fsRefusal(error)); }
      if (!stat.isFile()) throw refuse('NOT_A_FILE');
      if (stat.size === 0) throw refuse('EMPTY_FILE');
      if (stat.size > ATTACHMENT_MAX_BYTES) throw refuse('TOO_LARGE');
      let bytes: Buffer;
      try { bytes = await fs.promises.readFile(real); }
      catch (error) { throw refuse(fsRefusal(error)); }
      if (bytes.length !== stat.size) throw refuse('NOT_A_FILE');
      return { attachmentId: newId(), name: path.basename(real), path: real, size: bytes.length, sha256: digest(bytes), source };
    },
    checkLimits(list) {
      if (list.length > ATTACHMENT_MAX_FILES) return 'TOO_MANY';
      return list.reduce((total, item) => total + item.size, 0) > ATTACHMENT_MAX_BYTES ? 'TOO_LARGE' : null;
    },
    async readVerified(item) {
      let bytes: Buffer;
      try { bytes = await fs.promises.readFile(item.path); }
      catch { throw refuse('ATTACHMENT_CHANGED'); }
      if (bytes.length !== item.size || digest(bytes) !== item.sha256) throw refuse('ATTACHMENT_CHANGED');
      return bytes;
    },
  };
}
