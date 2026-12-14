import { releaseBucket } from "../../../src/bucket";
import { serveRelease } from "../../../src/releases";
export function GET(request: Request) {
  return serveRelease(request, releaseBucket());
}
export const HEAD = GET;
export const POST = GET;
export const PUT = GET;
export const DELETE = GET;
export const PATCH = GET;
export const OPTIONS = GET;
