import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import { inputsSchema } from "./inputs";

const manifest = JSON.parse(readFileSync("package.json", "utf8")) as { bb: { skills?: string[] } };
const skill = readFileSync("skills/flexible-worktrees/SKILL.md", "utf8");

it("ships its skill where BB imports plugin skills, named after its folder", () => {
  // BB imports every skills/<name>/SKILL.md unless bb.skills moves or disables the directory.
  expect(manifest.bb.skills ?? ["skills"]).toContain("skills");
  const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(skill)?.[1] ?? "";
  expect(frontmatter).toMatch(/^name: flexible-worktrees$/m);
  expect(frontmatter).toMatch(/^description: ".{40,}"$/m);
});

it("documents the registered provider id and only inputs the provider accepts", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "flexible-worktrees" });
  plugin(bb);
  expect(skill).toContain(`--environment-provider ${[...harness.registrations.environmentProviders.keys()][0]}`);
  const examples = [...skill.matchAll(/`(\{"target":.*?\})`|'(\{"target":.*?\})'/g)].map(m => m[1] ?? m[2]!);
  expect(examples.length).toBeGreaterThanOrEqual(8);
  for (const example of examples) expect(() => inputsSchema.parse(JSON.parse(example)), example).not.toThrow();
  await harness.lifecycle.dispose();
});
