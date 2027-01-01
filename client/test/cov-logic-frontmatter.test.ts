import { describe, it, expect } from "vitest";
import {
  neutralizeTimestamps, restoreTimestamps, getManagedValue, isTimestampValue, ignoredTimestampKeysPresent,
  maskedForDisplay, normalizedContent, normalizedHash, hasFrontmatter, IGNORED_TS_PLACEHOLDER,
} from "../src/frontmatter";
import { sha256hex } from "../src/chunker";

const KEYS = ["updated", "updated-*"];
const D1 = "2026-01-01T10:00:00+00:00";
const D2 = "2026-02-02T10:00:00+00:00";
const doc = (...fm: string[]) => `---\n${fm.join("\n")}\n---\nbody\n`;

describe("frontmatter detection", () => {
  it("treats an unclosed fence as body text, not frontmatter", () => {
    const t = `---\nupdated: ${D1}\nbody`;
    expect(hasFrontmatter(t)).toBe(false);
    expect(neutralizeTimestamps(t, KEYS)).toBe(t);
    expect(getManagedValue(t, "updated")).toBeUndefined();
  });

  it("reads past a byte-order mark and CRLF endings", () => {
    const t = `﻿---\r\nupdated: ${D1}\r\n---\r\nbody\r\n`;
    expect(getManagedValue(t, "updated")).toBe(D1);
  });

  it("reports an empty value and a missing key as undefined", () => {
    const t = doc("updated:", "title: x");
    expect(getManagedValue(t, "updated")).toBeUndefined();
    expect(getManagedValue(t, "nope")).toBeUndefined();
  });
});

describe("merge anchoring of timestamp lines", () => {
  it("replaces only ignored timestamp values inside the fences, preserving BOM and CRLF", () => {
    const t = `﻿---\r\nupdated: ${D1}\r\ntitle: ${D1}\r\nupdated-pc: soon\r\n  nested: ${D1}\r\n---\r\nupdated: ${D1}\r\n`;
    const out = neutralizeTimestamps(t, KEYS);
    expect(out).toBe(t.replace(`updated: ${D1}`, `updated: \u0000ts\u0000`));
  });

  it("is a no-op with no patterns or no frontmatter", () => {
    expect(neutralizeTimestamps(doc(`updated: ${D1}`), [])).toBe(doc(`updated: ${D1}`));
    expect(neutralizeTimestamps("plain\n", KEYS)).toBe("plain\n");
    expect(restoreTimestamps("merged", "local", [])).toBe("merged");
    expect(restoreTimestamps("plain\n", "local", KEYS)).toBe("plain\n");
  });

  it("restores the local value into the merged document and leaves other lines alone", () => {
    const local = doc(`updated: ${D1}`, "title: mine");
    const merged = neutralizeTimestamps(doc(`updated: ${D2}`, "title: theirs", "# comment"), KEYS);
    expect(restoreTimestamps(merged, local, KEYS)).toBe(doc(`updated: ${D1}`, "title: theirs", "# comment"));
  });

  it("drops an anchored key that the local document lacks", () => {
    const merged = neutralizeTimestamps(doc(`updated: ${D2}`, "title: t"), KEYS);
    expect(restoreTimestamps(merged, doc("title: t"), KEYS)).toBe(doc("title: t"));
  });
});

describe("timestamp value shape", () => {
  it.each([`"2026-01-01"`, `'2026-01-01 10:00'`, "2026-01-01T10:00:00.123Z"])("accepts %s", (v) => {
    expect(isTimestampValue(v)).toBe(true);
  });
  it.each(["2026", "5", `"`, `"2026-01-01'`, "reviewed by Bob"])("rejects %s", (v) => {
    expect(isTimestampValue(v)).toBe(false);
  });
});

describe("ignored keys present", () => {
  it("lists timestamp-valued ignored keys only, sorted and lower-cased", () => {
    const t = doc(`Updated-B: ${D1}`, `updated: ${D1}`, "updated-a: later", "- list", `title: ${D1}`);
    expect(ignoredTimestampKeysPresent(t, KEYS)).toBe("updated,updated-b");
  });
  it("is empty without patterns or frontmatter", () => {
    expect(ignoredTimestampKeysPresent(doc(`updated: ${D1}`))).toBe("");
    expect(ignoredTimestampKeysPresent("no fm", KEYS)).toBe("");
  });
});

describe("maskedForDisplay", () => {
  it("masks ignored timestamps but keeps the line visible", () => {
    expect(maskedForDisplay(doc(`updated: ${D1}  `, "updated-x: soon", "k: v ", "- item"), KEYS))
      .toBe(doc(`updated: ${IGNORED_TS_PLACEHOLDER}`, "updated-x: soon", "k: v", "- item"));
  });
  it("keeps trailing space on indented block-scalar lines and without patterns changes no values", () => {
    const t = doc("d: |", "  text  ", `updated: ${D1}`);
    expect(maskedForDisplay(t)).toBe(t);
  });
  it("returns plain text with line endings folded", () => {
    expect(maskedForDisplay("a  \r\nb", KEYS)).toBe("a  \nb");
  });
});

describe("content identity", () => {
  it("ignores timestamp-only differences but not a real value under an ignored key", () => {
    expect(normalizedContent(doc(`updated: ${D1}`), KEYS)).toBe(normalizedContent(doc(`updated: ${D2}`), KEYS));
    expect(normalizedContent(doc("updated: alice"), KEYS)).not.toBe(normalizedContent(doc("updated: bob"), KEYS));
  });
  it("keeps timestamps significant when no keys are ignored", () => {
    expect(normalizedContent(doc(`updated: ${D1}`))).not.toBe(normalizedContent(doc(`updated: ${D2}`)));
  });
  it("hashes undecodable bytes as they are", async () => {
    const bin = new Uint8Array([0xff, 0xfe, 0x0d, 0x0a]);
    expect(await normalizedHash(bin, KEYS)).toBe(await sha256hex(bin));
  });
});
