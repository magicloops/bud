/**
 * A command's output as plain text, from the raw PTY bytes stored for its
 * byte range (`terminal_command.output_byte_start..end`).
 *
 * The raw slice is what the shell wrote: CRLF line ends, colour codes, a
 * progress bar's every frame, zsh's reverse-video `%` partial-line mark, and
 * the OSC 133 `D` "command finished" marker that closes the range. The
 * agent (and the tool row in the web) want the text a person would read, so
 * this:
 *
 * - drops escape sequences whole: OSC / DCS / APC / PM / SOS strings (to BEL
 *   or ST, or to the end when cut off), CSI sequences, and two-byte `ESC x`
 *   sequences; other control characters are dropped too;
 * - applies line editing per line: `\r` returns to the start of the line and
 *   later text overwrites, `\b` steps back one column, and the CSI line edits
 *   a progress bar uses (`K` erase in line, `G` column) are honoured;
 * - trims trailing spaces on each line and drops leading and trailing blank
 *   lines.
 *
 * It is not a terminal emulator: cursor moves between lines (`ESC[A`, used by
 * some multi-line progress displays) are ignored, so such output can keep
 * stale lines. Screen views come from the daemon's emulator instead.
 */

const ESC = "\u001b";
const BEL = "\u0007";

/** Introducers of string sequences that end at BEL or ST (`ESC \`). */
const STRING_SEQUENCE_INTRODUCERS = new Set(["]", "P", "_", "^", "X"]);

class LineEditor {
  private readonly lines: string[] = [];
  private line: string[] = [];
  private col = 0;

  write(char: string): void {
    if (this.col < this.line.length) {
      this.line[this.col] = char;
    } else {
      while (this.line.length < this.col) this.line.push(" ");
      this.line.push(char);
    }
    this.col += 1;
  }

  newline(): void {
    this.lines.push(this.line.join(""));
    this.line = [];
    this.col = 0;
  }

  carriageReturn(): void {
    this.col = 0;
  }

  backspace(): void {
    this.col = Math.max(0, this.col - 1);
  }

  /** CSI K: 0 (default) cursor to end, 1 start to cursor, 2 whole line. */
  eraseInLine(mode: number): void {
    if (mode === 2) {
      this.line = [];
    } else if (mode === 1) {
      for (let i = 0; i <= this.col && i < this.line.length; i += 1) this.line[i] = " ";
    } else {
      this.line.length = Math.min(this.line.length, this.col);
    }
  }

  /** CSI G: 1-based column. */
  moveToColumn(column: number): void {
    this.col = Math.max(0, column - 1);
  }

  text(): string {
    const lines = [...this.lines, this.line.join("")].map((line) => line.trimEnd());
    let start = 0;
    let end = lines.length;
    while (start < end && lines[start] === "") start += 1;
    while (end > start && lines[end - 1] === "") end -= 1;
    return lines.slice(start, end).join("\n");
  }
}

function firstParam(params: string): number | null {
  const first = params.split(";")[0] ?? "";
  if (!/^\d+$/.test(first)) return null;
  return Number.parseInt(first, 10);
}

export function commandOutputText(raw: string): string {
  const chars = Array.from(raw);
  const editor = new LineEditor();
  let i = 0;
  while (i < chars.length) {
    const char = chars[i]!;
    if (char === ESC) {
      const next = chars[i + 1];
      if (next === undefined) break;
      if (STRING_SEQUENCE_INTRODUCERS.has(next)) {
        // To BEL or ST; a string cut off by the range end is dropped whole.
        let j = i + 2;
        while (j < chars.length && chars[j] !== BEL && !(chars[j] === ESC && chars[j + 1] === "\\")) j += 1;
        i = j >= chars.length ? j : chars[j] === BEL ? j + 1 : j + 2;
        continue;
      }
      if (next === "[") {
        // CSI: parameter bytes 0x30–0x3F, intermediates 0x20–0x2F, final 0x40–0x7E.
        let j = i + 2;
        while (j < chars.length && chars[j]! >= "0" && chars[j]! <= "?") j += 1;
        const params = chars.slice(i + 2, j).join("");
        while (j < chars.length && chars[j]! >= " " && chars[j]! <= "/") j += 1;
        const final = chars[j];
        if (final === undefined) break;
        if (final === "K") editor.eraseInLine(firstParam(params) ?? 0);
        else if (final === "G") editor.moveToColumn(firstParam(params) ?? 1);
        i = j + 1;
        continue;
      }
      // Two-byte (or with intermediates) escape: `ESC 7`, `ESC ( B`, `ESC =`.
      let j = i + 1;
      while (j < chars.length && chars[j]! >= " " && chars[j]! <= "/") j += 1;
      i = j + 1;
      continue;
    }
    if (char === "\n") editor.newline();
    else if (char === "\r") editor.carriageReturn();
    else if (char === "\b") editor.backspace();
    else if (char === "\t") editor.write("\t");
    else {
      const code = char.codePointAt(0)!;
      // Other C0 controls, DEL and C1 controls carry no text.
      if (code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code <= 0x9f)) editor.write(char);
    }
    i += 1;
  }
  return editor.text();
}
