// Which model Gwin talks to, and how, from the console's ai_agent_config row.
//
// The console stores an engine (anthropic or openai), a base URL, a model, an
// effort and a key. A null base URL means the engine's own address, the same
// defaults admin_save_ai_agent uses. Pure functions, so tests can run them.
//
// The key only ever goes to the stored address, over https, and redirects are
// refused so it cannot be forwarded. The ANTHROPIC_API_KEY secret is used only
// when the engine is anthropic, the row has no key, and the address is
// Anthropic's own.

export type Block =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } };

export type Engine = { kind: "anthropic" | "openai"; base: string; key: string; model: string; effort: string };

const DEFAULT_BASE = { anthropic: "https://api.anthropic.com", openai: "https://api.openai.com/v1" };
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** The engine to call, or null when there is none that can be called safely. */
export function engineFrom(settings: Record<string, unknown>, envKey: string | undefined): Engine | null {
  const kind = text(settings.engine) || "anthropic";
  if (kind !== "anthropic" && kind !== "openai") return null;
  let url: URL;
  try {
    url = new URL(text(settings.base_url) || DEFAULT_BASE[kind]);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  const base = url.href.replace(/\/+$/, "");
  const key = text(settings.api_key)
    || (kind === "anthropic" && base === DEFAULT_BASE.anthropic ? text(envKey) : "");
  const model = text(settings.model);
  if (!key || !/^[\w.:/-]{1,100}$/.test(model)) return null;
  const effort = EFFORTS.includes(text(settings.effort)) ? text(settings.effort) : "high";
  return { kind, base, key, model, effort };
}

/** The HTTP request for one question. */
export function requestFor(engine: Engine, system: string, user: string | Block[], maxTokens: number) {
  const init = (body: unknown, headers: Record<string, string>) => ({
    method: "POST",
    redirect: "error" as const,
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

  if (engine.kind === "anthropic") {
    // `thinking` is adaptive and carries NO budget_tokens: a budget is rejected
    // with a 400 on this model generation. Effort rides in output_config.
    return {
      url: `${engine.base}/v1/messages`,
      init: init({
        model: engine.model,
        max_tokens: maxTokens,
        system,
        thinking: { type: "adaptive" },
        output_config: { effort: engine.effort },
        messages: [{ role: "user", content: user }],
      }, { "x-api-key": engine.key, "anthropic-version": "2023-06-01" }),
    };
  }

  // Chat Completions, which OpenAI and the services that copy its API all
  // accept. max_completion_tokens covers reasoning as well as the answer.
  const content = typeof user === "string" ? user : user.map((block) =>
    block.type === "text"
      ? { type: "text", text: block.text }
      : { type: "image_url", image_url: { url: `data:${block.source.media_type};base64,${block.source.data}` } });
  return {
    url: `${engine.base}/chat/completions`,
    init: init({
      model: engine.model,
      max_completion_tokens: maxTokens,
      reasoning_effort: engine.effort,
      messages: [{ role: "developer", content: system }, { role: "user", content }],
    }, { authorization: `Bearer ${engine.key}` }),
  };
}

/** The answer's text, or null when there is no usable answer: a refusal, a
 *  reply cut off, or nothing at all. */
export function replyFrom(engine: Engine, message: any): string | null {
  if (engine.kind === "anthropic") {
    if (message?.stop_reason === "refusal") return null;
    // A thinking block comes first whenever the model thought, so the type is
    // checked rather than the first block being taken as the answer.
    const parts = (Array.isArray(message?.content) ? message.content : [])
      .filter((block: { type?: string }) => block?.type === "text")
      .map((block: { text?: string }) => block.text ?? "");
    return parts.length ? parts.join("\n") : null;
  }
  const choice = message?.choices?.[0];
  if (!choice || choice.message?.refusal || choice.finish_reason !== "stop") return null;
  return typeof choice.message?.content === "string" && choice.message.content.trim() ? choice.message.content : null;
}
