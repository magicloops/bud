import test from "node:test";
import assert from "node:assert/strict";
import { commandOutputText } from "./command-output-text.js";

const ESC = "\u001b";
const BEL = "\u0007";

test("command output text: zsh's partial-line mark and the OSC 133 D marker are dropped", () => {
  // The bytes a `python3 - <<'PY' … PY` command returned in fork a7863657.
  const raw = "120000 lines across 484 TypeScript files\r\n"
    + `${ESC}[1m${ESC}[7m%${ESC}[27m${ESC}[1m${ESC}[0m` + " ".repeat(199) + "\r \r"
    + `${ESC}]133;D;0${BEL}\n`;
  assert.equal(commandOutputText(raw), "120000 lines across 484 TypeScript files");
});

test("command output text: colour codes go and CRLF becomes LF", () => {
  const raw = `${ESC}[32mok${ESC}[0m 3 passed\r\n${ESC}[31;1mfail${ESC}[m 1 failed\r\n`;
  assert.equal(commandOutputText(raw), "ok 3 passed\nfail 1 failed");
});

test("command output text: a carriage-return progress bar keeps its last frame", () => {
  assert.equal(commandOutputText("start\r\n 10%\r 50%\r100%\r\ndone\r\n"), "start\n100%\ndone");
  // Shorter frames erase the rest of the line with CSI K.
  assert.equal(commandOutputText(`Downloading 100%\r${ESC}[KDone\r\n`), "Done");
  // Without an erase, the terminal shows the overwrite.
  assert.equal(commandOutputText("abcdef\rXY\n"), "XYcdef");
});

test("command output text: backspace, column moves, tabs and erase modes", () => {
  assert.equal(commandOutputText("abc\b\bZ\n"), "aZc");
  assert.equal(commandOutputText(`abcdef${ESC}[3GZ\n`), "abZdef");
  assert.equal(commandOutputText("a\tb\n"), "a\tb");
  assert.equal(commandOutputText(`keep${ESC}[2K\rnew\n`), "new");
  assert.equal(commandOutputText(`abcdef${ESC}[4G${ESC}[1K\n`), "    ef");
});

test("command output text: other sequences and controls carry no text", () => {
  const raw = `${ESC}]0;title${ESC}\\${ESC}(B${ESC}=${ESC}7hi${ESC}8\u0000\u0007\u007f\n`;
  assert.equal(commandOutputText(raw), "hi");
  // A sequence cut off by the end of the range is dropped whole.
  assert.equal(commandOutputText(`done\n${ESC}]133;D;`), "done");
  assert.equal(commandOutputText(`done\n${ESC}[3`), "done");
  assert.equal(commandOutputText(`done\n${ESC}`), "done");
});

test("command output text: blank edges go, inner blank lines and unicode stay", () => {
  assert.equal(commandOutputText("\r\n\r\nfirst\r\n\r\nlast  \r\n\r\n"), "first\n\nlast");
  assert.equal(commandOutputText("✓ café 🚀\r\n"), "✓ café 🚀");
  assert.equal(commandOutputText(""), "");
  assert.equal(commandOutputText(`${ESC}]133;D;0${BEL}`), "");
});
