/**
 * Offline tests for the pure parts of the agent: result rendering, plan
 * validation, the planner prompt, and the stream dedupe. No network, no keys.
 * Run with `npm test`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { capabilities, parsePlan, plannerPrompt, renderResult, toCatalog, TOOLS, type Course } from "../src/tools";
import { dedupeStreamedText } from "../src/workers-ai-stream";

const COURSES: Course[] = [
  { id: "165830", name: "CSE 5106 - Multi-Agent Systems (Spring, 2026)" },
  { id: "155084", name: "Fall_2025.CSE.5100.01 - Deep Reinforcement Learning" },
];
const DRL = COURSES[1];

const rows = (block: string) => block.split("\n").slice(1).map(l => JSON.parse(l));

// ── Rendering: the envelope every tool result reaches the model in ──

test("announcements: newest first, limited, and the cut is stated in the header", () => {
  // The bug: handed 18 announcements, the model answered "latest" with the oldest
  const data = Array.from({ length: 18 }, (_, i) => ({
    title: `Announcement ${i}`,
    posted_at: new Date(Date.UTC(2025, 8, 2 + i * 6)).toISOString(),
    message: "<p>Hello&nbsp;<b>class</b></p>",
    author: { display_name: "Prof. Someone" },
  }));
  const block = renderResult("canvas_get_announcements", { data }, DRL);
  const [header] = block.split("\n");
  assert.match(header, /course: Fall_2025\.CSE\.5100\.01 - Deep Reinforcement Learning/);
  assert.match(header, /8 of 18 shown/);
  assert.match(header, /sorted by posted_at, newest first/);
  assert.equal(rows(block)[0].title, "Announcement 17");
  assert.equal(rows(block)[0].message, "Hello class", "HTML is stripped");
  assert.ok(!block.includes("Prof. Someone"), "fields outside the view are dropped");
});

test("every course-scoped block names its course", () => {
  // The bug: 13 unlabelled assignments, and the model said there were none
  for (const [tool, spec] of Object.entries(TOOLS)) {
    if (!spec.courseScoped) continue;
    assert.match(renderResult(tool, { data: [] }, DRL), /course: Fall_2025/, tool);
  }
});

test("empty results say 0 of 0, errors are marked ERROR", () => {
  assert.equal(renderResult("canvas_get_todo_items", { data: [] }), "[canvas_get_todo_items · 0 of 0 shown · sorted by assignment.due_at, oldest first]");
  assert.equal(
    renderResult("canvas_get_grades", { error: "Canvas API error 401" }, DRL),
    "[canvas_get_grades · course: Fall_2025.CSE.5100.01 - Deep Reinforcement Learning · ERROR] Canvas API error 401",
  );
});

test("the size budget cuts whole rows and reports it", () => {
  // The bug: raw JSON sliced to 1500 chars left 2 of 19 courses, silently
  const data = Array.from({ length: 50 }, (_, i) => ({ name: `Assignment ${i} ` + "x".repeat(400), due_at: null }));
  const block = renderResult("canvas_get_assignments", { data }, DRL);
  const shown = rows(block).length;
  assert.ok(shown > 0 && shown < 50);
  assert.match(block.split("\n")[0], new RegExp(`${shown} of 50 shown`));
  assert.ok(rows(block).every(r => r.name.length <= 281), "long text is truncated");
});

test("all 19 courses fit, newest first, with unknown dates last", () => {
  const data = Array.from({ length: 19 }, (_, i) => ({
    id: 1000 + i, name: `Course ${i}`, course_code: `C${i}`,
    created_at: i === 0 ? null : new Date(Date.UTC(2021, i, 1)).toISOString(),
    teachers: [{ display_name: "Someone" }], enrollments: [{ user_id: 7 }],
  }));
  const block = renderResult("canvas_list_courses", { data });
  assert.match(block, /19 of 19 shown · sorted by created_at, newest first/);
  assert.equal(rows(block)[0].name, "Course 18");
  assert.equal(rows(block).at(-1).name, "Course 0");
});

test("grades show only the score fields", () => {
  const data = [{ type: "StudentEnrollment", user: { name: "Classmate" }, grades: { current_score: 97.5, current_grade: "A" } }];
  const block = renderResult("canvas_get_grades", { data }, DRL);
  assert.deepEqual(rows(block), [{ type: "StudentEnrollment", "grades.current_score": 97.5, "grades.current_grade": "A" }]);
});

// ── Plan validation: the registry and catalog decide, nothing is guessed ──

test("valid calls pass, with ids from the catalog", () => {
  const { calls, rejected } = parsePlan('[{"tool":"canvas_get_assignments","params":{"course_id":"165830"}}]', COURSES);
  assert.deepEqual(calls, [{ tool: "canvas_get_assignments", params: { course_id: "165830" } }]);
  assert.deepEqual(rejected, []);
});

test("calls emitted as JSON strings are accepted (seen live from Llama)", () => {
  const text = JSON.stringify([
    JSON.stringify({ tool: "canvas_list_courses", params: {} }),
    JSON.stringify({ tool: "canvas_get_modules", params: { course_id: "155084" } }),
  ]);
  assert.deepEqual(parsePlan(text, COURSES).calls.map(c => c.tool), ["canvas_list_courses", "canvas_get_modules"]);
});

test("course ids outside the catalog are rejected, never swapped for a guess", () => {
  // The bug: FIND_FROM_COURSES fell back to whichever course came first
  for (const id of ["FIND_FROM_COURSES", "5106", "Multi-Agent Systems"]) {
    const { calls, rejected } = parsePlan(`[{"tool":"canvas_get_grades","params":{"course_id":"${id}"}}]`, COURSES);
    assert.deepEqual(calls, [], id);
    assert.match(rejected[0], /is not one of the student's courses/, id);
  }
});

test("unknown tools, missing params and non-JSON are rejected with a reason", () => {
  assert.match(parsePlan('[{"tool":"canvas_submit_assignment","params":{}}]', COURSES).rejected[0], /unknown tool/);
  assert.match(parsePlan('[{"tool":"canvas_search_files","params":{"course_id":"165830"}}]', COURSES).rejected[0], /missing query/);
  assert.match(parsePlan("Sure! Here is the plan", COURSES).rejected[0], /not JSON/);
});

test("none, a bare object, code fences and numeric ids are handled", () => {
  assert.deepEqual(parsePlan('[{"tool":"none","params":{}}]', COURSES), { calls: [], rejected: [] });
  assert.equal(parsePlan('{"tool":"canvas_get_todo_items","params":{}}', COURSES).calls.length, 1);
  assert.equal(parsePlan('```json\n[{"tool":"canvas_get_quizzes","params":{"course_id":165830}}]\n```', COURSES).calls[0].params.course_id, "165830");
});

// ── Prompts are generated from the registry ──

test("the planner prompt lists every tool and course, and its example uses a real id", () => {
  const prompt = plannerPrompt(COURSES);
  for (const name of Object.keys(TOOLS)) assert.ok(prompt.includes(`- ${name} `), name);
  for (const c of COURSES) assert.ok(prompt.includes(`${c.id} | ${c.name}`), c.id);
  assert.ok(prompt.includes(`"course_id":"${COURSES[0].id}"`));
  assert.match(plannerPrompt([]), /unavailable/);
});

test("the capability list matches the registry and claims no write actions", () => {
  assert.equal(capabilities().split("\n").length, Object.keys(TOOLS).length);
  assert.doesNotMatch(capabilities(), /submit|post/i);
});

test("the catalog is newest first with string ids", () => {
  const catalog = toCatalog([
    { id: 1, name: "Old", created_at: "2021-01-01T00:00:00Z" },
    { id: 2, name: "New", created_at: "2026-01-01T00:00:00Z" },
  ]);
  assert.deepEqual(catalog, [{ id: "2", name: "New" }, { id: "1", name: "Old" }]);
});

// ── Stream dedupe ──

test("each token survives exactly once, even with events split across chunks", async () => {
  const events = ["I", " couldn", "'t", " retrieve"].map(t =>
    `data: ${JSON.stringify({ response: t, choices: [{ delta: { content: t } }] })}\n\n`);
  const bytes = new TextEncoder().encode(events.join("") + "data: [DONE]\n\n");
  // Split mid-event so a JSON line straddles two chunks
  const chunks = [bytes.slice(0, 37), bytes.slice(37, 90), bytes.slice(90)];
  const input = new ReadableStream<Uint8Array>({
    start(c) { chunks.forEach(ch => c.enqueue(ch)); c.close(); },
  });
  const out = await new Response(dedupeStreamedText(input)).text();
  const texts = out.split("\n").filter(l => l.startsWith("data: {")).map(l => {
    const e = JSON.parse(l.slice(6));
    return [e.response, e.choices?.[0]?.delta?.content].filter(Boolean).join("");
  });
  assert.equal(texts.join(""), "I couldn't retrieve");
  assert.ok(out.includes("data: [DONE]"));
});
