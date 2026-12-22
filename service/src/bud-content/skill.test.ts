import assert from "node:assert/strict";
import { test } from "node:test";
import { BUILT_IN_SKILLS } from "../agent/skills/index.js";
import { AGENT_SYSTEM_PROMPT } from "../agent/system-prompt.js";
import { isBudContentText, renderBudContent } from "./prompt-text.js";
import { catalogBytes, mergeSkills, parseSkill, renderSkillCatalog, SkillFormatError } from "./skill.js";

const file = (frontmatter: string, body = "Steps.\n") => `---\n${frontmatter}\n---\n${body}`;
const fails = (pattern: RegExp) => (error: unknown) => error instanceof SkillFormatError && pattern.test(error.message);

test("a SKILL.md parses to its name, a one-line description and its instructions", () => {
  assert.deepEqual(parseSkill(file("name: deploy\ndescription: Deploy the app."), "deploy"),
    { name: "deploy", description: "Deploy the app.", body: "Steps." });
  // Folded and quoted descriptions become one line; other fields are accepted and ignored.
  assert.equal(parseSkill(file("name: a-b2\ndescription: >\n  Does one thing\n  and another.\nlicense: MIT\nmetadata:\n  owner: me\nallowed-tools: x"), "a-b2").description,
    "Does one thing and another.");
  assert.equal(parseSkill(`${String.fromCharCode(0xfeff)}---\r\nname: x\r\ndescription: "Quoted: yes"\r\n---\r\n\r\nBody\r\n`, "x").description, "Quoted: yes");
  assert.equal(parseSkill("---\nname: x\ndescription: d\n---", "x").body, "");
  // A --- later in the file belongs to the instructions.
  assert.equal(parseSkill(file("name: x\ndescription: d", "One\n---\nTwo\n"), "x").body, "One\n---\nTwo");
});

test("a SKILL.md that is not a skill says why", () => {
  assert.throws(() => parseSkill("Just text.", "x"), fails(/must start with a frontmatter block/));
  assert.throws(() => parseSkill("---\nname: x\ndescription: d\n", "x"), fails(/must start with a frontmatter block/));
  assert.throws(() => parseSkill(file("description: d"), "x"), fails(/needs a name/));
  assert.throws(() => parseSkill(file("name: y\ndescription: d"), "x"), fails(/directory is "x"/));
  assert.throws(() => parseSkill(file("name: Bad_Name\ndescription: d"), "Bad_Name"), fails(/lowercase letters, digits and single hyphens/));
  assert.throws(() => parseSkill(file(`name: ${"a".repeat(65)}\ndescription: d`), "a".repeat(65)), fails(/at most 64/));
  assert.throws(() => parseSkill(file("name: x"), "x"), fails(/needs a description/));
  assert.throws(() => parseSkill(file("name: x\ndescription: '  '"), "x"), fails(/needs a description/));
  assert.throws(() => parseSkill(file("name: x\ndescription: 3"), "x"), fails(/needs a description/));
  assert.throws(() => parseSkill(file(`name: x\ndescription: ${"d".repeat(1025)}`), "x"), fails(/limit is 1024/));
  assert.throws(() => parseSkill(file("name: [x\ndescription: d"), "x"), fails(/not valid YAML/));
  assert.throws(() => parseSkill(file("- a\n- b"), "x"), fails(/must have name: and description:/));
});

test("the catalog lists skills by name, and a Bud's own skill replaces a built-in one", () => {
  assert.equal(renderSkillCatalog([]), null);
  const merged = mergeSkills([{ name: "frontend", description: "Built in." }, { name: "browser", description: "Browse." }],
    [{ name: "frontend", description: "Ours." }, { name: "deploy", description: "Deploy." }]);
  const catalog = renderSkillCatalog(merged)!;
  assert.deepEqual(catalog.split("\n").slice(2), ["- browser: Browse.", "- deploy: Deploy.", "- frontend: Ours."]);
  assert.match(catalog, /^# Skills\n.*skill_load/);
  assert.equal(catalogBytes([{ name: "a", description: "é" }]), Buffer.byteLength("- a: é\n"));
});

test("the Bud content message: instructions, then the catalog, either alone, or nothing", () => {
  const skills = [{ name: "deploy", description: "Deploy." }];
  assert.equal(renderBudContent(null), null);
  assert.equal(renderBudContent("  \n"), null);
  const both = renderBudContent("Use pnpm.\n", skills)!;
  assert.match(both, /^# This Bud's own instructions\n[^\n]+\n\nUse pnpm\.\n\n# Skills\n[^\n]+\n- deploy: Deploy\.$/);
  const catalogOnly = renderBudContent(null, skills)!;
  assert.ok(catalogOnly.startsWith("# Skills\n"));
  for (const text of [both, catalogOnly, renderBudContent("Use pnpm.")!]) assert.equal(isBudContentText(text), true);
  assert.equal(isBudContentText("This Bud has no machine connected yet."), false);
});

test("built-in skills: the guidance moved out of the base prompt, with the safety rule left in it", () => {
  assert.deepEqual(BUILT_IN_SKILLS.map(skill => skill.name), ["app-data", "automations", "browser", "contacts", "content", "delegation", "frontend", "health", "location", "places", "research", "web-view"]);
  assert.deepEqual(BUILT_IN_SKILLS.find(skill => skill.name === "content")?.cli, ["content.read", "content.publish"]);
  assert.deepEqual(BUILT_IN_SKILLS.find(skill => skill.name === "health")?.cli, ["health.workouts", "health.sleep", "source.request"]);
  assert.deepEqual(BUILT_IN_SKILLS.find(skill => skill.name === "delegation")?.cli, ["thread.list-buds","thread.start","thread.send","thread.wait","thread.stop"]);
  assert.deepEqual(BUILT_IN_SKILLS.find(skill => skill.name === "automations")?.cli, ["automation.list","automation.get","automation.history","automation.create-draft","automation.update-draft","automation.pause","automation.request-activation","automation.request-existing-contacts"]);
  assert.deepEqual(BUILT_IN_SKILLS.find(skill => skill.name === "contacts")?.cli, ["contacts.search", "contacts.get", "contacts.history", "source.request"]);
  assert.deepEqual(BUILT_IN_SKILLS.find(skill => skill.name === "app-data")?.cli, ["app.request", "source.request"]);
  const browser = BUILT_IN_SKILLS.find(skill => skill.name === "browser");
  const frontend = BUILT_IN_SKILLS.find(skill => skill.name === "frontend");
  // The descriptions are what make a Bud load them, so they say when.
  assert.match(frontend!.description, /Load it before writing or editing frontend code/);
  assert.match(browser!.description, /Load it before a browser task/);
  assert.match(frontend!.body, /mobile-first/);
  assert.match(frontend!.body, /viewport/);
  assert.match(browser!.body, /bud browser prepare/);
  // Said in one place only.
  assert.equal(AGENT_SYSTEM_PROMPT.includes("## Frontend guidance"), false);
  assert.equal(AGENT_SYSTEM_PROMPT.includes("mobile-first"), false);
  assert.equal(AGENT_SYSTEM_PROMPT.includes("bud browser prepare"), false);
  // What must hold whether or not a skill was loaded stays in the base prompt.
  assert.match(AGENT_SYSTEM_PROMPT, /browser_private_or_paused[\s\S]*never bypass this through the terminal, CDP, or another browser/);
  assert.match(AGENT_SYSTEM_PROMPT, /Before doing work a skill covers, call skill_load/);
});

test("prerequisites are simple names and compatibility is descriptive", () => {
  const header = "name: probe\ndescription: Verify\ncompatibility: Linux with Bash\nmetadata:\n  requires: ";
  const skill = parseSkill(file(header + "sh python3 sh\n  bud-cli: context web_view.list"), "probe");
  assert.deepEqual(skill.requires, ["sh","python3"]);
  assert.deepEqual(skill.cli, ["context","web_view.list"]);
  assert.equal(skill.compatibility, "Linux with Bash");
  for (const bad of ["-o", "cmd;echo", "/bin/sh", "[cmd]", "true"]) {
    assert.throws(() => parseSkill(file(header + bad), "probe"), SkillFormatError);
  }
});
