import { describe, expect, it } from "vitest";
import { compileRecallPattern } from "../../src/memory/optmem/regex.js";

const re = String.raw;

describe("OptMem Python re.I search semantics", () => {
  it.each([
    ["^[a-z]+$", "İıſK", true],
    [re`^\w+$`, "éЖ中文١²_", true], [re`^\w+$`, "a\u0301", false],
    [re`\bélève\b`, "aélève", false],
    [re`^\d+$`, "١２", true], [re`^\d+$`, "²", false],
    [re`^\s\S$`, "\u0085\ufeff", true],
    [re`(?a)^\w+$`, "é", false], ["(?a)[a-z]", "İ", false],
    ["(?a:é)(?u:é)", "éÉ", true], ["(?-i:Cat)cat", "CATCAT", false],
    ["(?x) a # comment\n b [ #]", "AB#", true],
    ["(?s)a.b", "a\nb", true], ["a.b", "a\nb", false],
    ["(?m)^two$", "one\ntwo\nthree", true], ["(?m)^two$", "one\rtwo\rthree", false],
    [re`last\Z`, "last\n", false], ["last$", "last\n", true],
    [re`(?P<word>\w+) (?P=word)`, "João JOÃO", true],
    [re`^(a)?b\1$`, "b", false], [re`^(ſ)\1$`, "ſS", false],
    [re`^(a|(b))+\2$`, "abaB", true],
    [re`^(a)?(?(1)b|c)$`, "ac", false], [re`^(?P<x>a)?(?(x)b|c)$`, "c", true],
    [re`(?<=ab)c`, "abc", true], [re`(?<!ab)c`, "abc", false],
    [re`(?=(a+))\1b`, "aaab", true],
    ["^(?>a|ab)c$", "abc", false], ["^(?:a|ab)c$", "abc", true],
    ["^a*+a$", "aaa", false], ["^a{,2}?b$", "aab", true],
    ["[]a]+", "]]a", true], [re`\101\x42\u0043\U0001F600`, "ABC😀", true],
    [re`\N{LATIN SMALL LETTER E WITH ACUTE}\N{LF}`, "É\n", true],
    [re`\N{HANGUL SYLLABLE GA}\N{CJK UNIFIED IDEOGRAPH-04E00}\N{TANGUT IDEOGRAPH-17000}`, "가一𗀀", true],
    [re`^(?:x(a(?(1)b|c)))+$`, "xacxab", false],
    [re`(a?)*?\1fact`, "#0 2026-10-07 fact", true],
    [re`^(a?){20000}+\1#`, "#0 fact", true],
  ])("%s searches %j → %s", (pattern, value, expected) => {
    expect(compileRecallPattern(pattern).test(value)).toBe(expected);
  });

  it.each([
    "[", "(?i:a", "(?P<x>a)(?P<x>b)", "(?P=x)", "(?au)a", "a**", "a{3,2}",
    re`\p{L}`, re`(a\1)`, re`[\d-a]`, re`\N{NOT A CHARACTER}`, "(?<=a+)b", "(?(2)a|b)",
  ])("rejects invalid Python pattern %s", pattern => {
    expect(() => compileRecallPattern(pattern)).toThrow(SyntaxError);
  });
});
