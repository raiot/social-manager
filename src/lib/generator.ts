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

type EditorialFormat = {
  name: string;
  instruction: string;
};

const POST_FORMATS = [
  {
    name: "consejo del dia",
    instruction: "Write a practical 'consejo del dia' with one clear everyday care tip. Keep it evergreen and non-medical.",
  },
  {
    name: "top 5 cuidados",
    instruction: "Write a compact 'top 5 cuidados' list. Use five short items, not a paragraph.",
  },
  {
    name: "hoy en el mundo de las mascotas",
    instruction:
      "Write a 'hoy en el mundo de las mascotas' style post about an evergreen daily-life observation, not breaking news or unsourced facts.",
  },
  {
    name: "mini historia",
    instruction: "Write a tiny caregiver moment or scene, then connect it softly to calmer pet care.",
  },
  {
    name: "pregunta para cuidadores",
    instruction: "Write a warm question that invites caregivers to reflect or reply, without asking for private medical details.",
  },
  {
    name: "checklist breve",
    instruction: "Write a brief checklist of simple care organization steps. Keep each item concrete.",
  },
  {
    name: "recordatorio amable",
    instruction: "Write a gentle reminder that reduces guilt and makes pet-care routines feel lighter.",
  },
  {
    name: "feature tip",
    instruction: "Write a practical PetMed feature tip. Mention one feature only, with a natural benefit.",
  },
  {
    name: "mito realista",
    instruction: "Write a simple myth-vs-reality style post about organization or routine, not medical claims.",
  },
] as const satisfies readonly EditorialFormat[];

const REPLY_FORMATS = [
  {
    name: "respuesta calida",
    instruction: "Write a warm, direct reply that responds to the topic without sounding promotional.",
  },
  {
    name: "respuesta con apoyo",
    instruction: "Write a supportive reply that validates the caregiver and adds one gentle thought.",
  },
  {
    name: "respuesta breve",
    instruction: "Write a very short reply, one or two sentences, with no sales language.",
  },
] as const satisfies readonly EditorialFormat[];

const FALLBACK_POST_TEXTS = [
  "PetMed ayuda a organizar recordatorios, vacunas, citas y notas para que cuidar a tus mascotas se sienta mas claro.",
  "Un cuidado mas tranquilo tambien empieza con tener lo importante a la mano: medicinas, citas y registros en un solo lugar.",
  "Para quienes cuidan bolitas de pelo con amor y mil pendientes, PetMed ayuda a poner un poco mas de orden en la rutina.",
] as const;

const FALLBACK_REPLY_TEXTS = [
  "Que bonito ver mas conversaciones sobre cuidar mejor a nuestras mascotas. En PetMed queremos acompanar ese cuidado con mas calma y carino.",
  "Totalmente. Cuidar a perritos y gatitos se siente mas ligero cuando la informacion importante esta ordenada.",
  "Las bolitas de pelo de la casa merecen cuidado con calma, constancia y mucho carino.",
] as const;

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

function pickFormat(input: GenerateInput): EditorialFormat {
  const formats = input.kind === "reply" ? REPLY_FORMATS : POST_FORMATS;
  return formats[Math.floor(Math.random() * formats.length)] ?? formats[0];
}

function fallbackText(input: GenerateInput): string {
  const texts = input.kind === "reply" ? FALLBACK_REPLY_TEXTS : FALLBACK_POST_TEXTS;
  return texts[Math.floor(Math.random() * texts.length)] ?? texts[0];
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
  const format = pickFormat(input);
  const prompt = [
    personality,
    "",
    "Constraints:",
    ...constraints.hard_rules.map((rule) => `- ${rule}`),
    "- Vary the structure, opening line, cadence, and content angle from post to post.",
    "- Do not always start with PetMed, 'Cuidar...', 'A veces...', or 'Un recordatorio...'.",
    "- Do not make every post a soft brand paragraph; use the requested editorial format.",
    "- Vary pet nouns naturally: mascotas, patitas, bolitas de pelo, perritos, gatitos, companeros de vida. Do not overuse any single one.",
    "- Spanish is preferred unless the topic explicitly asks for another language.",
    "",
    input.suggestion
      ? "Write a new short X post using the user's suggestion. Do not simply copy the previous draft."
      : input.kind === "reply"
        ? `Write one short reply for this X URL: ${input.xTargetUrl}`
        : "Write one short X post.",
    `Editorial format: ${format.name}`,
    `Format instruction: ${format.instruction}`,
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
    return { text, source: `xai-responses:${format.name}` };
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
  return { text, source: `${provider === "gemini" ? "gemini-openai-compatible" : "openai-compatible"}:${format.name}` };
}
