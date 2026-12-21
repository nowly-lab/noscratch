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
  // Returns false once a limit stops the walk.
  const walk = (dir: string, depth: number, folder: KnowledgeFolder | null): boolean => {
    for (const entry of entries(dir)) {
      if (++visited > max.maxVisited) { truncated = true; return false; }
      const full = path.join(dir, entry.name);
      if (entry.isFile()) {
        if (!folder) continue;
        if (files >= max.maxFiles) { truncated = true; return false; }
        files++; folder.files.push(relative(full));
      } else if (entry.isDirectory()) {
        if (depth + 1 > max.maxDepth) { truncated = true; continue; }
        let inner = folder;
        if (!inner && isKnowledge(entry.name)) {
          if (folders.length >= max.maxFolders) { truncated = true; return false; }
          inner = { path: relative(full), files: [] };
          folders.push(inner);
        }
        if (!walk(full, depth + 1, inner)) return false;
      }
      // Symbolic links and other entries are neither followed nor listed.
    }
    return true;
  };
  walk(root, 0, null);
  return { folders: folders.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0), truncated };
}
