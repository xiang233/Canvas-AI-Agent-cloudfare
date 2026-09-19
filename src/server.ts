import { AIChatAgent } from "@cloudflare/ai-chat";
import { createWorkersAI } from "workers-ai-provider";
import { generateText, streamText, convertToModelMessages } from "ai";
import { routeAgentRequest } from "agents";
import { buildSystemPrompt } from "./agent/prompt";
import { withDedupedStreams } from "./workers-ai-stream";
import type { CanvasConfig } from "./canvas-tools";
import { capabilities, parsePlan, plannerPrompt, renderResult, runCall, toCatalog, TOOLS, type Call, type Course } from "./tools";

export interface Env {
  AI: Ai;
  CanvasAgent: DurableObjectNamespace;
  ASSETS: Fetcher;
  CANVAS_URL: string;
  CANVAS_TOKEN: string;
}

const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const CATALOG_TTL_MS = 10 * 60 * 1000;

// Messages carry `content` when the client sends it, `parts` otherwise
function messageText(m: any): string {
  return typeof m?.content === "string" ? m.content
    : (m?.parts ?? []).filter((p: any) => p.type === "text").map((p: any) => p.text).join("");
}

export class CanvasAgent extends AIChatAgent<Env> {
  // The course list the planner picks ids from, kept per session for a few minutes
  private catalog?: { courses: Course[]; at: number };

  private async loadCatalog(cfg: CanvasConfig): Promise<{ courses: Course[]; error?: string }> {
    if (this.catalog && Date.now() - this.catalog.at < CATALOG_TTL_MS) return { courses: this.catalog.courses };
    try {
      const courses = toCatalog(await TOOLS.canvas_list_courses.run(cfg, {}));
      this.catalog = { courses, at: Date.now() };
      return { courses };
    } catch (e: any) {
      console.error(`[catalog] ${e.message}`);
      return { courses: [], error: e.message };
    }
  }

  async onChatMessage() {
    const workersAI = createWorkersAI({ binding: withDedupedStreams(this.env.AI) });
    const cfg: CanvasConfig = { baseUrl: this.env.CANVAS_URL, token: this.env.CANVAS_TOKEN };

    const userText = messageText(this.messages[this.messages.length - 1]);
    const conversation = this.messages.slice(-5, -1)
      .map((m: any) => `${m.role}: ${messageText(m).slice(0, 150)}`)
      .join("\n");

    // STEP 1: Plan. The planner sees the real course list, so it names courses
    // by id instead of by placeholder, and the plan is validated before running
    const catalog = await this.loadCatalog(cfg);
    let calls: Call[] = [];
    let rejected: string[] = [];
    try {
      const { text } = await generateText({
        model: workersAI(MODEL),
        system: plannerPrompt(catalog.courses),
        prompt: `${conversation}\nuser: ${userText}`,
        maxOutputTokens: 300,
        temperature: 0,
      });
      console.log(`[planner] ${text.slice(0, 300)}`);
      ({ calls, rejected } = parsePlan(text, catalog.courses));
    } catch (e: any) {
      rejected = [`planner failed: ${e.message}`];
    }
    if (rejected.length) console.error(`[plan] rejected: ${rejected.join("; ")}`);

    // STEP 2: Execute. Calls are independent now that ids come from the catalog
    const blocks: string[] = [];
    if (calls.length || rejected.length) {
      if (catalog.error) blocks.push(renderResult("canvas_list_courses", { error: catalog.error }));
      blocks.push(...await Promise.all(calls.map(call => runCall(call, cfg, catalog.courses))));
      blocks.push(...rejected.map(r => `[plan · ERROR] ${r}`));
    }
    const canvasContext = blocks.length
      ? `\n\n## Canvas data for this question\n${blocks.join("\n\n")}\n\nThe student asked: "${userText}"\nAnswer it from the blocks above.`
      : "";

    // STEP 3: Answer from the rendered blocks
    const result = streamText({
      model: workersAI(MODEL),
      system: buildSystemPrompt(capabilities()) + canvasContext,
      messages: await convertToModelMessages(this.messages),
      maxOutputTokens: 1024,
      // Low but not zero: a demo should answer the same question the same way
      temperature: 0.2,
    });

    return result.toUIMessageStreamResponse();
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/agents/")) {
      const agentResponse = await routeAgentRequest(request, env);
      if (agentResponse) return agentResponse;
    }
    return env.ASSETS.fetch(request);
  },
};
