/** Browser-safe complete Dwarf connection contract; no implicit endpoint defaults. */
export interface DwarfExpectedIdentity {
  sandboxId: string;
  generation: string;
}
export interface DwarfBootstrap extends DwarfExpectedIdentity {
  mode: 'dwarf';
  schemaVersion: 1;
  invocation: string;
  connectionId: string;
  host: '127.0.0.1';
  port: number;
  httpOrigin: string;
  wsUrl: string;
  fixtureNonce: string;
  fixtureUrl: string;
  secret: string;
}
const identity = (value: string | undefined): boolean =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const hex = (value: string | undefined): boolean => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const parseDwarfBootstrap = (json: string): DwarfBootstrap | null => {
  try {
    const b = JSON.parse(json) as Partial<DwarfBootstrap> | null;
    if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).length !== 13) return null;
    if (b.mode !== 'dwarf' || b.schemaVersion !== 1 || b.host !== '127.0.0.1') return null;
    if (
      ![b.sandboxId, b.generation, b.invocation, b.connectionId].every(identity) ||
      !hex(b.secret) ||
      !hex(b.fixtureNonce)
    )
      return null;
    if (typeof b.port !== 'number' || !Number.isInteger(b.port) || b.port < 1 || b.port > 65535) return null;
    const origin = `http://127.0.0.1:${b.port}`;
    if (
      b.httpOrigin !== origin ||
      b.wsUrl !== `ws://127.0.0.1:${b.port}/ws` ||
      b.fixtureUrl !== `${origin}/dwarf/fixture/${b.fixtureNonce}`
    )
      return null;
    return b as DwarfBootstrap;
  } catch {
    return null;
  }
};
export const assertDwarfBootstrapIdentity = (bootstrap: DwarfBootstrap, expected: DwarfExpectedIdentity): void => {
  if (bootstrap.sandboxId !== expected.sandboxId || bootstrap.generation !== expected.generation)
    throw new Error('Foreign Dwarf bootstrap');
};
