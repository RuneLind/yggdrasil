import { describe, test, expect } from "bun:test";
import { parseSyncRepos } from "../src/config.ts";

const ok = { name: "melosys-eessi", url: "https://github.com/navikt/melosys-eessi.git" };
const parse = (v: unknown) => parseSyncRepos(JSON.stringify(v));

describe("parseSyncRepos (YGGDRASIL_REPOS)", () => {
  test("unset or blank lists nothing and refuses nothing", () => {
    expect(parseSyncRepos(undefined)).toEqual({ repos: [], errors: [] });
    expect(parseSyncRepos("  ")).toEqual({ repos: [], errors: [] });
  });

  test("keeps languages and exclude", () => {
    const entry = { ...ok, languages: ["java", "kotlin"], exclude: ["**/build/**"] };
    expect(parse([entry])).toEqual({ repos: [entry], errors: [] });
  });

  test("a value that is not a JSON array refuses everything", () => {
    expect(parseSyncRepos("{nope").errors[0]).toMatch(/not valid JSON/);
    expect(parse(ok).errors).toEqual(["YGGDRASIL_REPOS must be a JSON array"]);
  });

  test.each([
    ["credentials in the url", { name: "x", url: "https://tok:x-oauth@github.com/navikt/x.git" }],
    ["another host", { name: "x", url: "https://gitlab.com/navikt/x.git" }],
    ["a lookalike host", { name: "x", url: "https://github.com.evil.io/navikt/x.git" }],
    ["http", { name: "x", url: "http://github.com/navikt/x.git" }],
    ["ssh", { name: "x", url: "git@github.com:navikt/x.git" }],
    ["no .git suffix", { name: "x", url: "https://github.com/navikt/x" }],
    ["a dot-only owner", { name: "x", url: "https://github.com/../x.git" }],
    ["a deeper path", { name: "x", url: "https://github.com/navikt/x/y.git" }],
    ["a name with a slash", { name: "a/b", url: ok.url }],
    ["a dot-only name", { name: "..", url: ok.url }],
    ["an unknown language", { ...ok, languages: ["cobol"] }],
    ["a non-string exclude", { ...ok, exclude: [1] }],
  ])("refuses %s with a reason and keeps the rest", (_label, bad) => {
    const { repos, errors } = parse([bad, { ...ok, name: "keep" }]);
    expect(repos.map((r) => r.name)).toEqual(["keep"]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^YGGDRASIL_REPOS\[0\] refused: /);
  });

  test("refuses a duplicate name", () => {
    const { repos, errors } = parse([ok, ok]);
    expect(repos).toHaveLength(1);
    expect(errors[0]).toMatch(/duplicate name/);
  });
});
