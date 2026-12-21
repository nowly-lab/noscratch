import * as fs from "node:fs";
import * as path from "node:path";

// The explore reply (the magnifier button) hands its LLM a list of every folder named knowledge
// under the working folder and the files below them. The service builds the list itself: Noscratch
// writes `*` into knowledge/.gitignore, and the LLMs' own search (ripgrep) skips ignored files.
// Hidden entries, node_modules and symbolic links are never followed or listed; .gitignore is not
// read. The walk stops at the limits, so a working folder holding a large repository stays fast.
export type KnowledgeFolderLimits = { maxFolders: number; maxFiles: number; maxVisited: number; maxDepth: number };
export type KnowledgeFolder = { path: string; files: string[] };
export type KnowledgeFolderList = { folders: KnowledgeFolder[]; truncated: boolean };
export const KNOWLEDGE_FOLDER_LIMITS: KnowledgeFolderLimits = { maxFolders: 50, maxFiles: 500, maxVisited: 20000, maxDepth: 8 };

const skipped = (name: string) => name.startsWith(".") || name === "node_modules";
const isKnowledge = (name: string) => name.toLowerCase() === "knowledge";

export function findKnowledgeFolders(root: string, limits: Partial<KnowledgeFolderLimits> = {}): KnowledgeFolderList {
  const max = { ...KNOWLEDGE_FOLDER_LIMITS, ...limits };
  const folders: KnowledgeFolder[] = [];
  let files = 0, visited = 0, truncated = false;
  // Sorted, so the list (and its truncation) is the same on every start.
  const entries = (dir: string): fs.Dirent[] => {
    try { return fs.readdirSync(dir, { withFileTypes: true }).filter(entry => !skipped(entry.name)).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0); }
    catch { return []; }
  };
  const relative = (full: string) => path.relative(root, full).split(path.sep).join("/");
  const visit = () => { if (++visited > max.maxVisited) { truncated = true; return false; } return true; };
  // Everything inside one knowledge folder; false once a limit stops the whole walk. A level past
  // maxDepth inside a knowledge folder leaves files out, so the list is marked partial.
  const list = (dir: string, depth: number, folder: KnowledgeFolder): boolean => {
    for (const entry of entries(dir)) {
      if (!visit()) return false;
      const full = path.join(dir, entry.name);
      if (entry.isFile()) {
        if (files >= max.maxFiles) { truncated = true; return false; }
        files++; folder.files.push(relative(full));
      } else if (entry.isDirectory()) {
        if (depth + 1 > max.maxDepth) { truncated = true; continue; }
        if (!list(full, depth + 1, folder)) return false;
      }
    }
    return true;
  };
  // Breadth first, so a shallow knowledge folder is found before a large sibling (a generated or
  // vendored tree) uses up maxVisited. Folders past maxDepth outside knowledge are simply not searched.
  const queue: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];
  search: for (let next = queue.shift(); next; next = queue.shift()) {
    for (const entry of entries(next.dir)) {
      if (!visit()) break search;
      if (!entry.isDirectory() || next.depth + 1 > max.maxDepth) continue;
      const full = path.join(next.dir, entry.name);
      if (!isKnowledge(entry.name)) { queue.push({ dir: full, depth: next.depth + 1 }); continue; }
      if (folders.length >= max.maxFolders) { truncated = true; break search; }
      const folder: KnowledgeFolder = { path: relative(full), files: [] };
      folders.push(folder);
      if (!list(full, next.depth + 1, folder)) break search;
    }
  }
  return { folders: folders.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0), truncated };
}
