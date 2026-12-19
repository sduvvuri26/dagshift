import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { cli } from "../src/cli.ts";
import { safeLog } from "../src/safe-log.ts";

describe("safeLog", () => {
  it("replaces CR, LF and other control characters with spaces", () => {
    assert.equal(safeLog("a\r\nb\nc\rd\te\u0000f\u001bg\u007fh\u0085i\u2028j"), "a  b c d e f g h i j");
  });

  it("leaves ordinary text, including non-ASCII, alone", () => {
    assert.equal(safeLog("dagshift/ünï-1.py: ok"), "dagshift/ünï-1.py: ok");
  });

  it("cuts the text to 500 characters", () => {
    assert.equal(safeLog("x".repeat(2000)).length, 500);
    assert.equal(safeLog("x".repeat(500)).length, 500);
    assert.equal(safeLog("abcdef", 3), "abc");
  });

  it("takes the message of an Error and copes with null and undefined", () => {
    assert.equal(safeLog(new Error("boom\nfake log line")), "boom fake log line");
    assert.equal(safeLog(undefined), "");
    assert.equal(safeLog(null), "");
  });
});

describe("the CLI prints outside text safely", () => {
  it("keeps a forged line break out of the unknown-command error", async () => {
    const errors: string[] = [];
    const code = await cli(["evil\n2026-01-01 [crew] forged line"], { out: () => undefined, err: (l) => errors.push(l) });
    assert.equal(code, 2);
    const first = (errors[0] ?? "").split("\n")[0] ?? "";
    assert.match(first, /unknown command "evil 2026-01-01 \[crew\] forged line"/);
  });
});
