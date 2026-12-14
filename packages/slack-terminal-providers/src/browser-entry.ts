import { z } from 'zod';
import { slackPlugin } from './slack.js';
import { chatworkPlugin } from './chatwork.js';
import { gmailPlugin } from './gmail.js';
import { xPlugin } from './x.js';
import { teamsPlugin } from './teams.js';
const request = z.strictObject({ tool: z.string(), arguments: z.record(z.string(), z.json()), expiresAt: z.number().int().positive().optional() });
const providers = [slackPlugin, chatworkPlugin, gmailPlugin, xPlugin, teamsPlugin];
export async function execute(raw: z.input<typeof request>) {
  const input = request.parse(raw);
  const provider = providers.find(p => input.tool.startsWith(p.name + '__'));
  const tool = provider?.tools.find(t => input.tool === provider.name + '__' + t.name);
  if (!tool) throw Error('CAPABILITY_UNAVAILABLE');
  return tool.execute(input.arguments, { expiresAt: input.expiresAt });
}
