import { describe, expect, it } from 'vitest';
import { assertDwarfBootstrapIdentity, parseDwarfBootstrap } from './dwarf-bootstrap.js';
const valid = {
  mode: 'dwarf',
  schemaVersion: 1,
  sandboxId: 'A',
  generation: 'gen',
  invocation: 'run',
  connectionId: 'conn',
  host: '127.0.0.1',
  port: 1234,
  httpOrigin: 'http://127.0.0.1:1234',
  wsUrl: 'ws://127.0.0.1:1234/ws',
  fixtureNonce: 'a'.repeat(64),
  fixtureUrl: `http://127.0.0.1:1234/dwarf/fixture/${'a'.repeat(64)}`,
  secret: 'b'.repeat(64),
};
describe('strict bootstrap boundary', () => {
  it('rejects_partial_foreign_and_remote_bootstrap', () => {
    expect(parseDwarfBootstrap('{')).toBeNull();
    for (const patch of [
      { mode: 'legacy' },
      { secret: '' },
      { sandboxId: '' },
      { host: 'localhost' },
      { port: 0 },
      { port: 65536 },
      { wsUrl: 'ws://127.0.0.1:9515/ws' },
      { fixtureUrl: valid.fixtureUrl + '?x=1' },
    ])
      expect(parseDwarfBootstrap(JSON.stringify({ ...valid, ...patch }))).toBeNull();
    for (const key of Object.keys(valid)) {
      const partial = { ...valid };
      Reflect.deleteProperty(partial, key);
      expect(parseDwarfBootstrap(JSON.stringify(partial))).toBeNull();
    }
    const bootstrap = parseDwarfBootstrap(JSON.stringify(valid));
    expect(bootstrap).toEqual(valid);
    if (!bootstrap) throw new Error('valid bootstrap refused');
    expect(() => assertDwarfBootstrapIdentity(bootstrap, { sandboxId: 'B', generation: 'gen' })).toThrow();
    expect(() => assertDwarfBootstrapIdentity(bootstrap, { sandboxId: 'A', generation: 'other' })).toThrow();
    expect(() => assertDwarfBootstrapIdentity(bootstrap, { sandboxId: 'A', generation: 'gen' })).not.toThrow();
  });
});
