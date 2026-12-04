import fs from 'node:fs';
import path from 'node:path';

// String IDs name one directory under brain/ and one .db file under conversations/.
export function isConversationId(value) {
  return typeof value === 'string' && value.length > 0 &&
    !/[\\/:*?"<>|\x00-\x1f]/u.test(value) && !/[. ]$/.test(value) &&
    !/^(?:con|nul|aux|prn|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value);
}

export function isLocalPath(value) {
  if (typeof value !== 'string' || !value || value.includes('\0')) return false;
  if (process.platform !== 'win32') return true;
  return !/^[\\/]{2}|^[a-z]:(?![\\/])/i.test(value);
}

function contains(root, candidate) {
  const rel = path.relative(root, candidate);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

// An explicitly selected root may itself be a Junction. Descendant links must stay inside it.
export function existingChild(root, ...parts) {
  const child = path.resolve(root, ...parts);
  if (!contains(root, child)) return '';
  try {
    const realRoot = fs.realpathSync.native(root);
    if (!isLocalPath(realRoot)) return '';
    let current = realRoot;
    for (const part of path.relative(root, child).split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) {
        current = fs.realpathSync.native(current);
        if (!contains(realRoot, current)) return '';
      }
    }
    return child;
  } catch {
    return '';
  }
}