import { loadConstraints, loadPersonality } from "./config";
import { readSecret } from "./secrets";

export interface GenerateInput {
  topic: string;
  kind: "post" | "reply";
  xTargetUrl?: string;
  previousText?: string;
  suggestion?: string;
}

export interface GenerateResult {
  text: string;
  source: string;
}

type GenerationProvider = "fallback" | "openai" | "xai" | "gemini";

interface XaiResponsePayload {
  output_text?: string;
  output?: Array<{
    type?: string;
    content?: Array<{
      type?: string;
      text?: string;
    }>;
  }>;
}

function fallbackText(input: GenerateInput): string {
  if (input.kind === "reply") {
    return `Que bonito ver mas conversaciones sobre cuidar mejor a nuestras patitas. En PetMed queremos acompanar ese cuidado con mas orden, calma y carino.`;
  }

  return `Nos emociona construir PetMed para que cuidar a nuestras patitas sea un poquito mas simple: recordatorios, orden y mas calma para las familias que las quieren.`;
}

export async function generateDraftText(input: GenerateInput): Promise<GenerateResult> {
  const constraints = loadConstraints();
  const personality = loadPersonality();
  const provider = constraints.generation.provider as GenerationProvider;

  if (provider === "fallback") {
    return { text: fallbackText(input), source: "fallback" };
  }

  const isXai = provider === "xai";
  const secretName =
    provider === "xai" ? "xai_api_key" : provider === "gemini" ? "gemini_api_key" : "openai_api_key";
  const apiKey = readSecret(secretName);
  if (!apiKey) {
    return { text: fallbackText(input), source: `fallback:no-${provider}-key` };
  }

  const baseUrl =
    readSecret(provider === "xai" ? "xai_base_url" : provider === "gemini" ? "gemini_base_url" : "openai_base_url") ??
    (provider === "xai"
      ? "https://api.x.ai/v1"
      : provider === "gemini"
        ? "https://generativelanguage.googleapis.com/v1beta/openai"
        : "https://api.openai.com/v1");
  const prompt = [
    personality,
    "",
    "Constraints:",
    ...constraints.hard_rules.map((rule) => `- ${rule}`),
    "",
    input.suggestion
      ? "Write a new short X post using the user's suggestion. Do not simply copy the previous draft."
      : input.kind === "reply"
        ? `Write one short reply for this X URL: ${input.xTargetUrl}`
        : "Write one short X post.",
    `Topic: ${input.topic}`,
    input.previousText ? `Previous draft: ${input.previousText}` : "",
    input.suggestion ? `User suggestion: ${input.suggestion}` : "",
    `Keep the final text under ${constraints.publishing.max_characters} characters.`,
    "Return only the post text. No hashtags unless they are genuinely useful. No quotation marks around the answer.",
  ].filter(Boolean).join("\n");

  if (isXai) {
    const response = await fetch(`${baseUrl.replace(/\/$/, "")}/responses`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: constraints.generation.model,
        temperature: constraints.generation.temperature,
        reasoning: {
          effort: constraints.generation.reasoning_effort ?? "low",
        },
        max_output_tokens: constraints.generation.max_output_tokens,
        store: false,
        input: [
          { role: "system", content: "You draft concise social posts that obey policy and user constraints." },
          { role: "user", content: prompt },
        ],
      }),
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`xAI generation failed: ${response.status} ${body.slice(0, 300)}`);
    }

    const json = (await response.json()) as XaiResponsePayload;
    const text =
      json.output_text?.trim() ??
      json.output
        ?.flatMap((item) => item.content ?? [])
        .find((content) => content.type === "output_text" && content.text)
        ?.text?.trim();
    if (!text) {
      throw new Error("xAI generation returned an empty response.");
    }
    return { text, source: "xai-responses" };
  }

  const response = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: constraints.generation.model,
      temperature: constraints.generation.temperature,
      reasoning_effort:
        provider === "gemini" && constraints.generation.reasoning_effort && constraints.generation.reasoning_effort !== "none"
          ? constraints.generation.reasoning_effort
          : undefined,
      messages: [
        { role: "system", content: "You draft concise social posts that obey policy and user constraints." },
        { role: "user", content: prompt },
      ],
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`${provider === "gemini" ? "Gemini" : "OpenAI-compatible"} generation failed: ${response.status} ${body.slice(0, 300)}`);
  }

  const json = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const text = json.choices?.[0]?.message?.content?.trim();
  if (!text) {
    throw new Error("OpenAI-compatible generation returned an empty response.");
  }
  return { text, source: provider === "gemini" ? "gemini-openai-compatible" : "openai-compatible" };
}
