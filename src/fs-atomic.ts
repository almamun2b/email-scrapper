import fs from 'node:fs';

/**
 * Replaces a file via a temp file and rename, so a crash never leaves it truncated. Outputs hold personal data,
 * so a new file is readable by its owner only (an existing file keeps its mode).
 */
export function writeFileAtomic(file: string, text: string): void {
  const tmp = file + '.tmp';
  let mode = 0o600;
  try { mode = fs.statSync(file).mode & 0o777; } catch { /* new file */ }
  fs.writeFileSync(tmp, text, { mode });
  fs.chmodSync(tmp, mode); // the umask may have narrowed it
  fs.renameSync(tmp, file);
}
