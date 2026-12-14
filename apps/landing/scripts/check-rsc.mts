import path from "node:path";
import { assertPatchedRsc } from "../src/rsc-guard.ts";

const serverDir = path.resolve(import.meta.dirname, "../dist/server");
const { decoders } = assertPatchedRsc(serverDir);
console.log(`RSC guard: ${decoders.length} server decoder file(s) carry the CVE-2026-126187 fix: ${decoders.join(", ")}`);
