import { describe, expect, test } from "bun:test";
import { InputBuffer, parseInput } from "./input";

describe("terminal input", () => {
  test("parses Vim characters, controls, and arrows", () => {
    expect(parseInput("jk\x13\x1b[A")).toEqual([
      { type: "char", char: "j" }, { type: "char", char: "k" }, { type: "ctrl-s" }, { type: "up" },
    ]);
  });

  test("preserves Kitty release events so callers do not type twice", () => {
    expect(parseInput("\x1b[110;1:3u")).toEqual([{ type: "char", char: "n", event: "release" }]);
  });

  test("distinguishes Ctrl+Shift+R through the Kitty keyboard protocol", () => {
    expect(parseInput("\x1b[114;6u")).toEqual([{ type: "ctrl-shift-r", event: "press" }]);
  });

  test("keeps multiline bracketed paste as one event", () => {
    expect(parseInput("\x1b[200~one\ntwo\x1b[201~")).toEqual([{ type: "paste", text: "one\ntwo" }]);
  });

  test("buffers a paste split across terminal chunks", () => {
    const buffer = new InputBuffer();
    expect(buffer.feed(Buffer.from("\x1b[200~one"))).toBeNull();
    expect(buffer.feed(Buffer.from("two\x1b[201~"))).toBe("\x1b[200~onetwo\x1b[201~");
  });

  test("a UTF-8 character crossing terminal reads survives typing and pasting", () => {
    const bytes = Buffer.from("📚");
    for (let cut = 1; cut < bytes.length; cut++) {
      const input = new InputBuffer();
      expect(input.feed(bytes.subarray(0, cut))).toBeNull();
      expect(input.feed(bytes.subarray(cut))).toBe("📚");
      expect(input.feed(Buffer.concat([Buffer.from("\x1b[200~résumé "), bytes.subarray(0, cut)]))).toBeNull();
      expect(input.feed(Buffer.concat([bytes.subarray(cut), Buffer.from("\x1b[201~")]))).toBe("\x1b[200~résumé 📚\x1b[201~");
    }
  });
});

test("Kitty sends the physical key before its associated text", () => {
  expect(parseInput("\x1b[100;2;68u\x1b[47;2;63u\x1b[101;1;233u\x1b[0;;97:769u")).toEqual(
    ["D", "?", "é", "a\u0301"].map(char => ({ type: "char", char, event: "press" })),
  );
  expect(parseInput("\x1b[106;2u\x1b[47:63;2u")).toEqual([
    { type: "char", char: "J", event: "press" }, { type: "char", char: "?", event: "press" },
  ]);
});

test("lock state does not disable shortcuts, type modifiers or lose arrow repeats", () => {
  expect(parseInput("\x1b[57441;2u\x1b[110;129;110u\x1b[115;133u\x1b[1;129:2B\x1b[3;1:3~")).toEqual([
    { type: "char", char: "n", event: "press" }, { type: "ctrl-s", event: "press" },
    { type: "down", event: "repeat" }, { type: "delete", event: "release" },
  ]);
  expect(parseInput("\x1b[?27u\x1b[1114112u")).toEqual([]);
});

test("read boundaries inside paste delimiters, mouse and keyboard codes never leak commands", () => {
  const bytes = Buffer.from("x\x1b[200~d\rq\x1b[201~\x1b[200~📚\x1b[201~\x1b[<0;5;3M\x1b[106;2;74u");
  for (let split = 1; split < bytes.length; split++) {
    const input = new InputBuffer();
    const events = [bytes.subarray(0, split), bytes.subarray(split)].flatMap(chunk => parseInput(input.feed(chunk) ?? ""));
    expect(events).toEqual(parseInput(bytes));
  }
});

test("a lone legacy Escape still works and a complete paste never flushes an unfinished one", () => {
  const input = new InputBuffer();
  expect(input.feed(Buffer.from("n\x1b"))).toBe("n");
  expect(input.awaitingEscape).toBeTrue();
  expect(input.flushEscape()).toBe("\x1b");
  expect(input.flushEscape()).toBeNull();
  expect(input.feed(Buffer.from("\x1b[200~a\x1b[201~\x1b[200~b\x1b"))).toBe("\x1b[200~a\x1b[201~");
  expect(input.flushEscape()).toBeNull();
  expect(input.feed(Buffer.from("[201~"))).toBe("\x1b[200~b\x1b[201~");
});
