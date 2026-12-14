import type { Disposable } from "./types.cjs";
export const theme = { background: "#101319", foreground: "#e0e5ed", cursor: "#ffffff" };
export type OscTerminal = {
  parser: { registerOscHandler(id: number, handler: (data: string) => boolean | Promise<boolean>): Disposable };
};
// Matches the pinned xterm 5.5 default ANSI palette.
const base = [
  "2e3436",
  "cc0000",
  "4e9a06",
  "c4a000",
  "3465a4",
  "75507b",
  "06989a",
  "d3d7cf",
  "555753",
  "ef2929",
  "8ae234",
  "fce94f",
  "729fcf",
  "ad7fa8",
  "34e2e2",
  "eeeeec",
];
const levels = [0, 95, 135, 175, 215, 255];
const hex = (value: number) => value.toString(16).padStart(2, "0");
function palette(index: number): string {
  if (index < 16) return base[index] ?? "";
  if (index >= 232) return hex(8 + (index - 232) * 10).repeat(3);
  const n = index - 16;
  return [Math.floor(n / 36), Math.floor(n / 6) % 6, n % 6]
    .map((x) => hex(levels[x] ?? 0))
    .join("");
}
export function installColorQueries(terminal: OscTerminal, reply: (data: string) => void): void {
  const answer = (code: number | string, color: string) =>
    reply(
      `\x1b]${code};rgb:${(color
        .replace("#", "")
        .match(/../g) ?? [])
        .map((x) => x + x)
        .join("/")}\x1b\\`,
    );
  const colors = [theme.foreground, theme.background, theme.cursor];
  for (const id of [10, 11, 12])
    terminal.parser.registerOscHandler(id, (data) => {
      data.split(";").forEach((value, offset) => {
        const color = colors[id - 10 + offset];
        if (value === "?" && color) answer(id + offset, color);
      });
      return true;
    });
  terminal.parser.registerOscHandler(4, (data) => {
    const parts = data.split(";");
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const raw = parts[i] ?? "";
      const index = Number(raw);
      if (
        /^\d+$/.test(raw) &&
        Number.isInteger(index) &&
        index >= 0 &&
        index <= 255 &&
        parts[i + 1] === "?"
      )
        answer(`4;${index}`, palette(index));
    }
    return true;
  });
}
