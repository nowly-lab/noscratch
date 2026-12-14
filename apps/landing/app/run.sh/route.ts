import script from "../../launcher/run.sh?raw";
import { serveLauncher } from "../../src/launcher";
export function GET(request: Request) {
  return serveLauncher(request, script);
}
export const HEAD = GET;
export const POST = GET;
export const PUT = GET;
export const DELETE = GET;
export const PATCH = GET;
export const OPTIONS = GET;
