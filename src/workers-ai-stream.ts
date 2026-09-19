/**
 * Workers AI streams each event with the text in both `response` and
 * `choices[0].delta.content`, and workers-ai-provider (through 4.0.0) emits a
 * text-delta for each, so every token reached the client twice. Drop the
 * OpenAI-style copy whenever the native field carries the same event's text.
 */
export function dedupeStreamedText(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  const fix = (line: string): string => {
    const m = /^data:\s?(.*)$/.exec(line);
    if (!m || m[1] === "[DONE]") return line;
    try {
      const event = JSON.parse(m[1]);
      const delta = event.choices?.[0]?.delta;
      if (event.response && delta?.content) {
        delete delta.content;
        return "data: " + JSON.stringify(event);
      }
    } catch {}
    return line;
  };
  return stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) controller.enqueue(encoder.encode(fix(line) + "\n"));
    },
    flush(controller) {
      buffer += decoder.decode();
      if (buffer) controller.enqueue(encoder.encode(fix(buffer)));
    },
  }));
}

export function withDedupedStreams(ai: Ai): Ai {
  return new Proxy(ai, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (typeof value !== "function") return value;
      if (prop !== "run") return value.bind(target);
      return async (...args: unknown[]) => {
        const out = await value.apply(target, args);
        return out instanceof ReadableStream ? dedupeStreamedText(out) : out;
      };
    },
  });
}
