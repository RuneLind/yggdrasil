import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { writeFile } from "fs/promises";
import { join } from "path";
import { createFixtureRepo, type FixtureRepo } from "./helpers/fixture-repo.ts";
import { git } from "./helpers/git.ts";
import { detectChanges } from "../src/search/detect-changes.ts";

/**
 * detect_changes on files holding a NUL byte, which the indexer reads with each NUL as a
 * space: the container rule must parse the same text, and git must not hide the change
 * behind "Binary files differ".
 *
 * Run with: `YGGDRASIL_INTEGRATION_TESTS=1 bun test tests/detect-changes-nul.integration.test.ts`
 */
const RUN = process.env.YGGDRASIL_INTEGRATION_TESTS === "1";

/** Index `base` at c0, commit `head` as c1, and diff c1 against c0 on the base side. */
async function baseSideRun(files: Record<string, string>, path: string, head: string) {
  const repo = await createFixtureRepo(files);
  try {
    await git(repo.path, "init", "-q", "-b", "main");
    await git(repo.path, "add", ".");
    await git(repo.path, "commit", "-q", "-m", "c0");
    await repo.reindex();
    await writeFile(join(repo.path, path), head);
    await git(repo.path, "commit", "-q", "-am", "c1");
    const result = await detectChanges(repo.name, { ref: "HEAD^!" });
    expect(result?.side).toBe("base");
    return {
      changed: result!.changedSymbols.map((s) => s.qualified_name),
      dropped: result!.droppedContainers,
      kept: result!.keptContainers,
    };
  } finally {
    await repo.cleanup();
  }
}

const K_FILE = "src/main/kotlin/p/K.kt";
const kotlin = (literal: string) => `package p

class K {
    val s = "${literal}"

    // note one
    fun a(): Int {
        return 1
    }

    fun b(): Int {
        return 2
    }
}
`;
const kotlinHead = (literal: string) => kotlin(literal).replace("note one", "note two").replace("return 2", "return 20");

describe.skipIf(!RUN)("detect_changes container rule on a Kotlin file with a NUL byte", () => {
  test("drops the class exactly as for the same file with a space", async () => {
    // `*.kt diff` makes git diff the file as text, so only the container rule's parse differs.
    const attrs = { ".gitattributes": "*.kt diff\n" };
    const withSpace = await baseSideRun({ ...attrs, [K_FILE]: kotlin("a b") }, K_FILE, kotlinHead("a b"));
    expect(withSpace).toEqual({ changed: ["p.K.b"], dropped: ["p.K"], kept: [] });
    const withNul = await baseSideRun({ ...attrs, [K_FILE]: kotlin("a\0b") }, K_FILE, kotlinHead("a\0b"));
    expect(withNul).toEqual(withSpace);
  }, 30_000);
});

const J_FILE = "src/main/java/p/J.java";
const JAVA = `package p;

public class J {
    String s = "a\0b";

    int a() {
        return 1;
    }

    int b() {
        return 2;
    }
}
`;

describe.skipIf(!RUN)("detect_changes on a file git would call binary", () => {
  test("a changed method in a Java file with an early NUL is reported", async () => {
    const result = await baseSideRun({ [J_FILE]: JAVA }, J_FILE, JAVA.replace("return 2", "return 20"));
    expect(result.changed).toContain("p.J.b");
  }, 30_000);
});
