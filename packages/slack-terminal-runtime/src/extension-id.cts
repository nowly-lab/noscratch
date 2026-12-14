// Chromium crx_file::id_util::GenerateIdForPath, shared by the allowed list and Chrome discovery.
import { createHash } from 'node:crypto';
/** SHA-256 of the absolute path bytes, first 16 bytes as hex mapped 0-f -> a-p. */
export function extensionIdForPath(absolutePath: string): string {
  return createHash('sha256')
    .update(Buffer.from(absolutePath, 'utf8'))
    .digest('hex')
    .slice(0, 32)
    .replace(/[0-9a-f]/g, digit => String.fromCharCode(97 + parseInt(digit, 16)));
}
