/**
 * Tool registry: the single source for what the planner is told, how a plan is
 * validated, and how each result is shown to the model.
 *
 * Every result reaches the model in the same envelope: a header saying which
 * tool and course it came from, how many items are shown out of how many Canvas
 * returned, and their order, followed by one projected row per line. Per-tool
 * differences (fields, order, row limit) are declared here as data, not coded
 * as special cases, so a new tool gets the same guarantees by adding an entry.
 */

import * as Canvas from "./canvas-tools";

export interface Course {
  id: string;
  name: string;
}

export interface Call {
  tool: string;
  params: Record<string, string>;
}

interface View {
  /** Fields shown to the model, as dotted paths into each item */
  fields: string[];
  sort?: { by: string; order: "asc" | "desc" };
  /** At most this many rows; the header always reports how many were cut */
  limit: number;
}

interface ToolSpec {
  /** One line for the planner and the answerer's capability list */
  description: string;
  /** Takes a course_id, which must come from the student's course list */
  courseScoped?: boolean;
  /** Other required params, name -> description for the planner */
  params?: Record<string, string>;
  run(cfg: Canvas.CanvasConfig, params: Record<string, string>): Promise<unknown>;
  view: View;
}

export const TOOLS: Record<string, ToolSpec> = {
  canvas_list_courses: {
    description: "the student's courses",
    run: cfg => Canvas.listCourses(cfg),
    view: { fields: ["name", "course_code", "start_at", "end_at"], sort: { by: "created_at", order: "desc" }, limit: 50 },
  },
  canvas_get_todo_items: {
    description: "the student's to-do list across all courses",
    run: cfg => Canvas.getTodoItems(cfg),
    view: {
      fields: ["context_name", "type", "assignment.name", "assignment.due_at", "assignment.points_possible", "quiz.title", "quiz.due_at"],
      sort: { by: "assignment.due_at", order: "asc" },
      limit: 20,
    },
  },
  canvas_get_upcoming_events: {
    description: "upcoming events and due dates across all courses",
    run: cfg => Canvas.getUpcomingEvents(cfg),
    view: { fields: ["title", "context_name", "type", "start_at", "end_at"], sort: { by: "start_at", order: "asc" }, limit: 20 },
  },
  canvas_get_calendar_events: {
    description: "calendar events from today on",
    run: cfg => Canvas.getCalendarEvents(cfg),
    view: { fields: ["title", "context_name", "start_at", "end_at", "location_name"], sort: { by: "start_at", order: "asc" }, limit: 20 },
  },
  canvas_get_groups: {
    description: "the student's group memberships",
    run: cfg => Canvas.getGroups(cfg),
    view: { fields: ["name", "members_count"], limit: 20 },
  },
  canvas_get_grades: {
    description: "the student's current grade in one course",
    courseScoped: true,
    run: (cfg, p) => Canvas.getGrades(cfg, p.course_id),
    view: { fields: ["type", "grades.current_score", "grades.current_grade", "grades.final_score", "grades.final_grade"], limit: 5 },
  },
  canvas_get_assignments: {
    description: "assignments in one course, with due dates and points",
    courseScoped: true,
    run: (cfg, p) => Canvas.getAssignments(cfg, p.course_id),
    view: { fields: ["name", "due_at", "points_possible", "submission_types"], sort: { by: "due_at", order: "asc" }, limit: 50 },
  },
  canvas_get_announcements: {
    description: "instructor announcements in one course",
    courseScoped: true,
    run: (cfg, p) => Canvas.getAnnouncements(cfg, p.course_id),
    view: { fields: ["title", "posted_at", "message"], sort: { by: "posted_at", order: "desc" }, limit: 8 },
  },
  canvas_get_discussions: {
    description: "discussion topics in one course",
    courseScoped: true,
    run: (cfg, p) => Canvas.getDiscussions(cfg, p.course_id),
    view: {
      fields: ["title", "posted_at", "last_reply_at", "discussion_subentry_count", "message"],
      sort: { by: "last_reply_at", order: "desc" },
      limit: 10,
    },
  },
  canvas_get_files: {
    description: "files in one course",
    courseScoped: true,
    run: (cfg, p) => Canvas.getFiles(cfg, p.course_id),
    view: { fields: ["display_name", "size", "updated_at"], sort: { by: "updated_at", order: "desc" }, limit: 40 },
  },
  canvas_search_files: {
    description: "files in one course matching a search term",
    courseScoped: true,
    params: { query: "search term" },
    run: (cfg, p) => Canvas.searchFiles(cfg, p.course_id, p.query),
    view: { fields: ["display_name", "size", "updated_at"], sort: { by: "updated_at", order: "desc" }, limit: 20 },
  },
  canvas_get_modules: {
    description: "modules (units) of one course",
    courseScoped: true,
    run: (cfg, p) => Canvas.getModules(cfg, p.course_id),
    view: { fields: ["name", "items_count"], sort: { by: "position", order: "asc" }, limit: 50 },
  },
  canvas_get_quizzes: {
    description: "quizzes in one course",
    courseScoped: true,
    run: (cfg, p) => Canvas.getQuizzes(cfg, p.course_id),
    view: {
      fields: ["title", "due_at", "points_possible", "question_count", "time_limit"],
      sort: { by: "due_at", order: "asc" },
      limit: 30,
    },
  },
};

// ── Rendering ────────────────────────────────────────────────────────

const MAX_TEXT = 280;
const MAX_BLOCK_CHARS = 8000;

function pick(item: unknown, path: string): unknown {
  return path.split(".").reduce<any>((o, k) => (o == null ? undefined : o[k]), item);
}

function cleanValue(v: unknown): unknown {
  if (typeof v !== "string") return v;
  const text = v.includes("<")
    ? v.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim()
    : v;
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + "…" : text;
}

function project(item: unknown, fields: string[]): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  for (const f of fields) {
    const v = cleanValue(pick(item, f));
    if (v != null && v !== "" && !(Array.isArray(v) && v.length === 0)) row[f] = v;
  }
  return row;
}

/** Items missing the key sort last in either order */
export function compareBy(by: string, order: "asc" | "desc") {
  return (a: unknown, b: unknown): number => {
    const x = pick(a, by), y = pick(b, by);
    if (x == null || y == null) return x == null ? (y == null ? 0 : 1) : -1;
    const c = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
    return order === "asc" ? c : -c;
  };
}

function describeSort({ by, order }: { by: string; order: "asc" | "desc" }): string {
  const isDate = /_at$/.test(by);
  const how = order === "desc" ? (isDate ? "newest first" : "descending") : (isDate ? "oldest first" : "ascending");
  return `sorted by ${by}, ${how}`;
}

/**
 * The envelope every tool result reaches the model in. Rows are cut by the
 * view's limit and by a size budget, never silently: the header states
 * "N of M shown".
 */
export function renderResult(
  tool: string,
  outcome: { data: unknown } | { error: string },
  course?: Course,
): string {
  const spec = TOOLS[tool];
  const head = [tool, course ? `course: ${course.name}` : ""];
  const header = (parts: string[]) => `[${parts.filter(Boolean).join(" · ")}]`;

  if ("error" in outcome) return `${header([...head, "ERROR"])} ${outcome.error}`;

  const { data } = outcome;
  if (!Array.isArray(data)) return `${header(head)}\n${JSON.stringify(project(data, spec.view.fields))}`;

  const sorted = spec.view.sort ? [...data].sort(compareBy(spec.view.sort.by, spec.view.sort.order)) : data;
  const lines: string[] = [];
  let size = 0;
  for (const item of sorted.slice(0, spec.view.limit)) {
    const line = JSON.stringify(project(item, spec.view.fields));
    if (size + line.length > MAX_BLOCK_CHARS) break;
    lines.push(line);
    size += line.length + 1;
  }
  const meta = [...head, `${lines.length} of ${data.length} shown`, spec.view.sort ? describeSort(spec.view.sort) : ""];
  return header(meta) + (lines.length ? "\n" + lines.join("\n") : "");
}

// ── Planning ─────────────────────────────────────────────────────────

/** Canvas course objects -> the catalog the planner picks ids from, newest first */
export function toCatalog(raw: unknown): Course[] {
  if (!Array.isArray(raw)) return [];
  return [...raw]
    .sort(compareBy("created_at", "desc"))
    .map((c: any) => ({ id: String(c.id), name: String(c.name ?? c.course_code ?? c.id) }));
}

function signature(spec: ToolSpec): string {
  const params: Record<string, string> = {
    ...(spec.courseScoped ? { course_id: "id from the course list" } : {}),
    ...spec.params,
  };
  const entries = Object.entries(params);
  return entries.length ? `{ ${entries.map(([k, d]) => `${k}: ${d}`).join(", ")} }` : "{}";
}

/** One line per tool, for the answerer's system prompt */
export function capabilities(): string {
  return Object.values(TOOLS).map(t => `- ${t.description}`).join("\n");
}

export function plannerPrompt(courses: Course[]): string {
  const tools = Object.entries(TOOLS).map(([name, t]) => `- ${name} ${signature(t)}: ${t.description}`);
  const catalog = courses.length
    ? courses.map(c => `${c.id} | ${c.name}`).join("\n")
    : "(unavailable: do not use tools that need a course_id)";
  // The course-scoped example uses a real id, so the format it teaches is one
  // the validator accepts
  const ex = courses[0];
  const example = ex
    ? `\n"what's my grade in ${ex.name}?" -> [{"tool":"canvas_get_grades","params":{"course_id":"${ex.id}"}}]`
    : "";

  return `You are a tool planner. Given the conversation and the student's latest message, output ONLY a JSON array of tool calls needed to answer it.

Tools:
${tools.join("\n")}
- none {}: no Canvas data needed

The student's courses (id | name):
${catalog}

Rules:
- course_id must be an id from the course list above. Pick the course the message refers to, or the one the conversation was about if the message says "that course", "it", etc.
- Output ONLY a valid JSON array of {"tool": ..., "params": {...}} objects, no explanation

Examples:
"what courses am I in?" -> [{"tool":"canvas_list_courses","params":{}}]
"any upcoming deadlines?" -> [{"tool":"canvas_get_todo_items","params":{}},{"tool":"canvas_get_upcoming_events","params":{}}]${example}
"how do I study for exams?" -> [{"tool":"none","params":{}}]`;
}

/**
 * Validate planner output against the registry and the catalog. Calls that fail
 * are returned as reasons, never repaired by guessing: a wrong course is worse
 * than an honest "couldn't retrieve".
 */
export function parsePlan(text: string, courses: Course[]): { calls: Call[]; rejected: string[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/```(?:json)?/g, "").trim());
  } catch {
    return { calls: [], rejected: [`planner output was not JSON: ${text.slice(0, 120)}`] };
  }

  const calls: Call[] = [];
  const rejected: string[] = [];
  for (let item of Array.isArray(raw) ? raw : [raw]) {
    // Llama sometimes emits each call as a JSON string rather than an object
    if (typeof item === "string") {
      try { item = JSON.parse(item); } catch { rejected.push(`unparseable call: ${item.slice(0, 80)}`); continue; }
    }
    const tool = (item as any)?.tool;
    if (tool === "none") continue;
    const spec = TOOLS[tool];
    if (!spec) { rejected.push(`unknown tool ${JSON.stringify(tool)}`); continue; }

    const params: Record<string, string> = {};
    for (const [k, v] of Object.entries((item as any).params ?? {})) params[k] = String(v);

    if (spec.courseScoped && !courses.some(c => c.id === params.course_id)) {
      rejected.push(`${tool}: course_id ${JSON.stringify(params.course_id ?? null)} is not one of the student's courses`);
      continue;
    }
    const missing = Object.keys(spec.params ?? {}).filter(k => !params[k]);
    if (missing.length) { rejected.push(`${tool}: missing ${missing.join(", ")}`); continue; }

    calls.push({ tool, params });
  }
  return { calls, rejected };
}

/** Run one validated call and render it; failures become ERROR envelopes */
export async function runCall(call: Call, cfg: Canvas.CanvasConfig, courses: Course[]): Promise<string> {
  const course = courses.find(c => c.id === call.params.course_id);
  try {
    return renderResult(call.tool, { data: await TOOLS[call.tool].run(cfg, call.params) }, course);
  } catch (e: any) {
    // The model only sees a generic error; keep the real one visible in `wrangler tail`
    console.error(`[tool] ${call.tool} failed: ${e.message}`);
    return renderResult(call.tool, { error: e.message }, course);
  }
}
