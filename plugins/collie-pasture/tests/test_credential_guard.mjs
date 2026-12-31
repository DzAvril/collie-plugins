import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const drawer = read("static/drawer.js");
const settings = read("static/settings.js");
const html = read("static/index.html");
const server = read("server.py");
const norm = (s) => s.replace(/\s+/g, " ");

test("no JS composer keeps a real <form> + submit button (credential-heuristic removal)", () => {
  for (const [name, src] of [["drawer.js", drawer], ["settings.js", settings]]) {
    assert.doesNotMatch(src, /el\(\s*["']form["']/, `${name}: must not create <form>`);
    assert.doesNotMatch(src, /createElement\(\s*["']form["']/, `${name}: must not create <form>`);
    assert.doesNotMatch(src, /\.type\s*=\s*["']submit["']/, `${name}: must not use type=submit`);
  }
  assert.doesNotMatch(html, /<form[\s>]/i, "index.html must not contain a <form>");
  assert.doesNotMatch(html, /type=["']submit["']/i, "index.html must not contain a submit button");
  // Defense in depth: the server already blocks native form submission.
  assert.match(server, /form-action\s*'none'/, "CSP must keep form-action 'none'");
});

test("markNonCredentialField defines the full password-manager ignore contract", () => {
  const start = drawer.indexOf("function markNonCredentialField");
  const end = drawer.indexOf("function markComposerGroup", start);
  assert.ok(start >= 0 && end > start, "canonical helper exists in drawer.js");
  const helper = drawer.slice(start, end);
  for (const token of [
    'setAttribute("autocomplete", "off")',
    'setAttribute("data-1p-ignore", "true")',
    'setAttribute("data-lpignore", "true")',
    'setAttribute("data-bwignore", "true")',
    'setAttribute("data-form-type", "other")',
  ]) {
    assert.ok(helper.includes(token), `helper must set ${token}`);
  }
  // No SMS/2FA code autocomplete token may be applied to these free-text fields.
  assert.doesNotMatch(drawer + settings + html, /autocomplete\s*=\s*["']one-time-code["']/i);
});

test("every drawer composer field is marked with a neutral name and ignore attributes", () => {
  const n = norm(drawer);
  // One neutral name per converted/input field (7 composers + low-risk inputs).
  const expectedNames = [
    "reply",            // topic drawer reply textarea
    "topic",            // whistle topic chip / spawn topic
    "task",             // whistle task textarea (say + spawn)
    "cwd",              // spawn working directory
    "agent_label",       // spawn agent label
    "agent_followup",   // live-agent direct follow-up
    "decision_note",     // decision inline "补充一句"
    "topic_name",       // rename bar
    "timer_spec",       // windmill rule
    "timer_topic",      // windmill topic
    "timer_text",       // windmill note
    "peer_message",      // peer DM composer
    "autopen_duration", // barn auto-pen custom number
    "barn_filter",      // barn history filter
  ];
  for (const name of expectedNames) {
    assert.match(
      n,
      new RegExp(`markNonCredentialField\\([\\s\\S]{0,600}?["']${name}["']`),
      `drawer field "${name}" must be passed through markNonCredentialField`
    );
  }
  const callCount = (drawer.match(/markNonCredentialField\(/g) || []).length - 1; // exclude definition
  assert.ok(callCount >= expectedNames.length,
    `expected at least ${expectedNames.length} marked drawer fields, found ${callCount}`);

  // Structural conversion for each formerly high-risk composer class.
  for (const cls of [
    "reply-composer", "whistle-composer", "whistle-spawn-composer",
    "decision-inline-form", "rename-bar",
  ]) {
    assert.match(n, new RegExp(`markComposerGroup\\([\\s\\S]{0,160}?["'][^"']*${cls}[^"']*["']`),
      `composer .${cls} must be a marked group (div), not a form`);
  }
});

test("settings zone name/keyword inputs are marked (contact/autofill heuristic)", () => {
  const n = norm(settings);
  for (const name of ["zone_name", "zone_keywords"]) {
    assert.match(
      n,
      new RegExp(`markNonCredentialField\\([\\s\\S]{0,300}?["']${name}["']`),
      `settings field "${name}" must be marked`
    );
  }
});

test("static index.html search/city inputs carry name + ignore attributes", () => {
  for (const id of ["wp-city-input", "search-input"]) {
    const match = html.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`));
    assert.ok(match, `#${id} rendered in index.html`);
    const tag = match[0];
    for (const attr of [
      'name="',
      'autocomplete="off"',
      'data-1p-ignore="true"',
      'data-lpignore="true"',
      'data-bwignore="true"',
      'data-form-type="other"',
    ]) {
      assert.ok(tag.includes(attr), `#${id} must include ${attr}`);
    }
  }
});

test("all five JS-only async composers have independent re-entrancy locks + repeat guard", () => {
  const locks = [
    "followSubmitting", // Agent direct follow-up
    "renameSubmitting",  // topic rename / merge
    "timerSubmitting",   // windmill timer creation
    "replySubmitting",   // topic drawer reply
    "whistleSubmitting", // whistle say/spawn
  ];
  for (const lock of locks) {
    assert.match(drawer, new RegExp(`let ${lock} = false`), `${lock} declared`);
    assert.match(drawer, new RegExp(`if \\(${lock}\\) return`), `${lock} re-entrancy guard`);
    assert.match(drawer, new RegExp(`finally[\\s\\S]{0,200}?${lock} = false`),
      `${lock} released in finally`);
  }
  const repeatGuards = drawer.match(/if \(ev\.repeat\) return;/g) || [];
  assert.ok(repeatGuards.length >= 5,
    `expected >=5 keydown ev.repeat guards (one per composer), got ${repeatGuards.length}`);
});

test("reply placeholder is static and never embeds the dynamic topic title", () => {
  assert.ok(drawer.includes('输入回复…（可贴图）'), "static safe reply placeholder present");
  assert.doesNotMatch(drawer, /回复「/, "dynamic 回复「title」 placeholder template removed");
  // The screenshot trigger title must not be interpolated into any input placeholder.
  const titleLike = drawer.match(/placeholder\s*=\s*`[^`]*\$\{[^`]*\}`/g) || [];
  for (const tpl of titleLike) {
    // Agent/peer labels are not credential keywords; the topic title template is the flagged one.
    assert.ok(!/topic|title|shortTitle/.test(tpl),
      `placeholder must not interpolate topic title: ${tpl}`);
  }
});
