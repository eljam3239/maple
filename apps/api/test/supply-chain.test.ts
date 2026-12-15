import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

// Policy checks for the files that decide what runs in production and in CI.
// Each is parsed into its structure first (Dockerfile instructions, YAML
// documents), and the assertions are about meaning, not text. What the built
// image actually contains (non-root, no Prisma CLI, refusing to start without a
// CA) is checked against the real image by the `image` job in CI.
const ROOT = path.resolve(__dirname, "../../..");
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8");
const readYaml = (file: string) => parseYaml(read(file));

interface Instruction {
  keyword: string;
  args: string;
}
interface Stage {
  base: string;
  name?: string;
  instructions: Instruction[];
}

/**
 * Split a Dockerfile into build stages of instructions, following the
 * Dockerfile reference: comments are lines starting with #, and a trailing
 * backslash continues an instruction onto the next line.
 */
function parseDockerfile(text: string): Stage[] {
  const logical: string[] = [];
  let pending = "";
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!pending && (line === "" || line.startsWith("#"))) continue;
    if (line.endsWith("\\")) {
      pending += line.slice(0, -1) + " ";
      continue;
    }
    logical.push(pending + line);
    pending = "";
  }

  const stages: Stage[] = [];
  for (const line of logical) {
    const [keyword, ...rest] = line.split(/\s+/);
    const args = rest.join(" ");
    if (keyword.toUpperCase() === "FROM") {
      const words = rest.filter((w) => !w.startsWith("--"));
      const asAt = words.findIndex((w) => w.toUpperCase() === "AS");
      stages.push({ base: words[0], name: asAt >= 0 ? words[asAt + 1] : undefined, instructions: [] });
    } else {
      stages.at(-1)?.instructions.push({ keyword: keyword.toUpperCase(), args });
    }
  }
  return stages;
}

describe("parseDockerfile", () => {
  // The checks below are only as good as the parser, so pin it to a worked
  // example of the syntax rules it relies on.
  it("splits stages and joins continued lines", () => {
    const stages = parseDockerfile(
      "# comment\nFROM node:22@sha256:abc AS base\nRUN a \\\n && b\n\nFROM base AS runtime\nUSER node\nCMD [\"x\"]\n",
    );
    expect(stages).toEqual([
      { base: "node:22@sha256:abc", name: "base", instructions: [{ keyword: "RUN", args: "a && b" }] },
      {
        base: "base",
        name: "runtime",
        instructions: [{ keyword: "USER", args: "node" }, { keyword: "CMD", args: '["x"]' }],
      },
    ]);
  });
});

describe("Dockerfile", () => {
  const stages = parseDockerfile(read("Dockerfile"));
  const stageNames = new Set(stages.map((s) => s.name));

  it("pins every external base image by digest, so a rebuild cannot silently change Node", () => {
    const external = stages.filter((s) => !stageNames.has(s.base));
    expect(external.length).toBeGreaterThan(0);
    for (const { base } of external) {
      // Stay on Node 22: a new major is a deliberate change, not a rebuild.
      expect(base).toMatch(/^node:22-slim@sha256:[0-9a-f]{64}$/);
    }
  });

  it("runs the server as the unprivileged node user", () => {
    // The final stage is the image that ships; its last USER before CMD is
    // the user the server process runs as.
    const runtime = stages.at(-1)!;
    const cmdAt = runtime.instructions.findIndex((i) => i.keyword === "CMD");
    expect(cmdAt).toBeGreaterThan(-1);
    const user = runtime.instructions.slice(0, cmdAt).filter((i) => i.keyword === "USER").at(-1);
    expect(user?.args).toBe("node");
  });
});

describe("lockfile", () => {
  it("does not tie the Prisma CLI to @prisma/client, which would ship it in the production install", () => {
    // In pnpm's lockfile format a snapshot records the peers it was resolved
    // with among its dependencies (optional peers under optionalDependencies).
    // If @prisma/client's snapshot lists `prisma`, a --prod install brings the
    // whole CLI with it (see .pnpmfile.cjs).
    type Snapshot = {
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    const lock = readYaml("pnpm-lock.yaml") as { snapshots: Record<string, Snapshot | null> };
    const client = Object.entries(lock.snapshots).filter(([key]) => key.startsWith("@prisma/client@"));
    expect(client.length).toBeGreaterThan(0);
    for (const [key, snapshot] of client) {
      const installed = Object.keys({ ...snapshot?.dependencies, ...snapshot?.optionalDependencies });
      expect(installed, key).toContain("@prisma/client-runtime-utils");
      expect(installed, key).not.toContain("prisma");
      expect(installed, key).not.toContain("typescript");
    }
  });
});

describe("GitHub configuration", () => {
  type Workflow = {
    permissions?: unknown;
    jobs: Record<string, { permissions?: unknown; steps?: { uses?: string }[] }>;
  };
  const workflows = fs
    .readdirSync(path.join(ROOT, ".github/workflows"))
    .filter((f) => /\.ya?ml$/.test(f))
    .map((file) => ({ file, workflow: readYaml(`.github/workflows/${file}`) as Workflow }));

  it("pins every action to a full commit SHA, since a tag can be moved to other code", () => {
    expect(workflows.length).toBeGreaterThan(0);
    for (const { file, workflow } of workflows) {
      for (const job of Object.values(workflow.jobs)) {
        for (const { uses } of job.steps ?? []) {
          if (!uses || uses.startsWith("./")) continue;
          expect(uses, `${file}: ${uses}`).toMatch(/^[^@]+@[0-9a-f]{40}$/);
        }
      }
    }
  });

  it("gives workflows a read-only token", () => {
    for (const { file, workflow } of workflows) {
      expect(workflow.permissions, file).toEqual({ contents: "read" });
      for (const [name, job] of Object.entries(workflow.jobs)) {
        expect(job.permissions, `${file}: ${name}`).toBeUndefined();
      }
    }
  });

  it("has Dependabot watching npm, the base image and the actions", () => {
    const config = readYaml(".github/dependabot.yml") as {
      updates: { "package-ecosystem": string; directory: string }[];
    };
    const watched = config.updates.map((u) => `${u["package-ecosystem"]} ${u.directory}`);
    expect(watched).toEqual(expect.arrayContaining(["npm /", "docker /", "github-actions /"]));
  });
});
