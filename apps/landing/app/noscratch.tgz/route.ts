import { serveRetiredLauncherPackage } from "../../src/launcher";
export function GET(request: Request) {
  return serveRetiredLauncherPackage(request);
}
export const HEAD = GET;
export const POST = GET;
export const PUT = GET;
export const DELETE = GET;
export const PATCH = GET;
export const OPTIONS = GET;
