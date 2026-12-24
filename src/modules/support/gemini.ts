import { env } from '../../config/env.js';

const BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const TIMEOUT_MS = 8_000;

/** One piece of a message. Unknown fields, such as thought signatures, must be sent back untouched. */
export interface Part {
  text?: string;
  thought?: boolean;
  functionCall?: { id?: string; name: string; args?: unknown };
  functionResponse?: { id?: string; name: string; response: object };
  [field: string]: unknown;
}

export interface Content {
  role: 'user' | 'model';
  parts: Part[];
}

export interface GenerateOptions {
  system: string;
  contents: Content[];
  tools: object[];
  /** ANY makes the model call a tool; NONE makes it answer. */
  toolMode: 'AUTO' | 'ANY' | 'NONE';
}

/** Sends one turn to Gemini and returns the model's message. Throws if there is no complete one. */
export async function generate({ system, contents, tools, toolMode }: GenerateOptions): Promise<Content> {
  const res = await fetch(`${BASE_URL}/${env.GEMINI_MODEL}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents,
      tools: [{ functionDeclarations: tools }],
      toolConfig: { functionCallingConfig: { mode: toolMode } },
      generationConfig: { maxOutputTokens: 1024, thinkingConfig: { thinkingLevel: 'LOW' } },
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Gemini returned ${res.status}: ${(await res.text()).slice(0, 300)}`);

  const body = (await res.json()) as {
    candidates?: { content?: Content; finishReason?: string }[];
    promptFeedback?: { blockReason?: string };
  };
  const candidate = body.candidates?.[0];
  if (candidate?.finishReason !== 'STOP' || !candidate.content?.parts?.length) {
    const why = body.promptFeedback?.blockReason ?? candidate?.finishReason ?? 'no candidates';
    throw new Error(`Gemini gave no complete answer: ${why}`);
  }
  return candidate.content;
}
