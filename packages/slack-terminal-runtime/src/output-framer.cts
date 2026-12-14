// Emit only parser-complete chunks so a serialized screen plus subsequent output is sufficient.
export function createOutputFramer(): (data: string) => string {
  let carry = "";
  return (data: string): string => {
    const text = carry + data;
    let mode = "ground",
      safe = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (mode === "ground") {
        if (c === 27) mode = "escape";
        else if (c === 0x9b) mode = "csi";
        else if ([0x90, 0x9d, 0x9e, 0x9f].includes(c)) mode = "string";
      } else if (mode === "escape") {
        if (c === 91) mode = "csi";
        else if ([93, 80, 94, 95, 88].includes(c)) mode = "string";
        else if (c >= 0x20 && c <= 0x2f) mode = "intermediate";
        else mode = "ground";
      } else if (mode === "intermediate") {
        if (c >= 0x30 && c <= 0x7e) mode = "ground";
      } else if (mode === "csi") {
        if (c >= 0x40 && c <= 0x7e) mode = "ground";
      } else if (mode === "string") {
        if (c === 7 || c === 0x9c) mode = "ground";
        else if (c === 27) mode = "string-escape";
      } else if (mode === "string-escape") {
        mode = c === 92 ? "ground" : "string";
      }
      // ESC restarts any non-string sequence, including a half-written CSI.
      if (c === 27 && mode !== "string-escape") mode = "escape";
      if (c === 0x18 || c === 0x1a) mode = "ground";
      if (mode === "ground" && !(c >= 0xd800 && c <= 0xdbff)) safe = i + 1;
    }
    carry = text.slice(safe);
    if (carry.length > 1024 * 1024) throw Error("Terminal control sequence exceeded limit");
    return text.slice(0, safe);
  };
}
