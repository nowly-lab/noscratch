import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { z } from 'zod';

// Checked readers for the repository-level product metadata used by tooling.
const ProductVersion = z.object({ version: z.string(), buildNumber: z.unknown() });
const ProductBrand = z.object({ name: z.string(), bundleName: z.string(), filePrefix: z.string() });
export type ProductVersion = z.infer<typeof ProductVersion>;
export type ProductBrand = z.infer<typeof ProductBrand>;
const versionFile = new URL('../../product-version.json', import.meta.url);
const brandFile = new URL('../../product-brand.json', import.meta.url);
export async function readProductVersion(): Promise<ProductVersion> {
  return ProductVersion.parse(JSON.parse(await fs.readFile(versionFile, 'utf8')));
}
export async function readProductBrand(): Promise<ProductBrand> {
  return ProductBrand.parse(JSON.parse(await fs.readFile(brandFile, 'utf8')));
}
export function readProductBrandSync(): ProductBrand {
  return ProductBrand.parse(JSON.parse(readFileSync(brandFile, 'utf8')));
}
export function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
}
