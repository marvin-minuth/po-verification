// Claude API wrapper (native fetch, no SDK — repo convention).
//
// Model shape per SPEC §9 and the claude-api skill:
// - POST api.anthropic.com/v1/messages, headers x-api-key + anthropic-version 2023-06-01
// - model from env CLAUDE_MODEL (default "claude-opus-4-8"), max_tokens 16000
//   (SPEC §9 says 8000; raised because `thinking` tokens count against
//    max_tokens and the verification call can otherwise hit stop_reason
//    "max_tokens" → throw → dead take. See INTEGRATION-NOTES §2.)
// - thinking: { type: "adaptive" }  (NO temperature/top_p/top_k — they 400 on Opus 4.8)
// - PDF as a document block (base64, no line breaks) BEFORE the text block
// - output_config.format = json_schema; first text block is parsed + Zod-validated

import { z } from "zod";
import { getEnv } from "./env.js";
import type { VerifyOrderInput, FallbackCandidate } from "./types.js";
import {
  EXTRACTION_SYSTEM,
  EXTRACTION_USER,
  EXTRACTION_SCHEMA,
  ExtractionZod,
  FALLBACK_SYSTEM,
  buildFallbackUser,
  FALLBACK_SCHEMA,
  FallbackZod,
  VERIFY_SYSTEM,
  buildVerifyUser,
  VERIFY_SCHEMA,
  VerificationZod,
  assertLineCoverage,
  type ExtractionResult,
  type FallbackMatchResult,
  type VerificationResult,
} from "./prompts.js";

interface AnthropicResponse {
  content: Array<{ type: string; text?: string }>;
  stop_reason: string | null;
}

export async function callClaude<T>(opts: {
  system: string;
  userText: string;
  pdfBase64?: string; // base64 WITHOUT line breaks
  schema: object; // JSON Schema (additionalProperties:false everywhere, all fields required)
  zod: z.ZodType<T>; // second-pass validation
}): Promise<T> {
  const apiKey = getEnv("ANTHROPIC_API_KEY");
  const model = process.env.CLAUDE_MODEL || "claude-opus-4-8";

  const content: unknown[] = [];
  if (opts.pdfBase64) {
    // Document block BEFORE the text block; strip any whitespace/newlines.
    content.push({
      type: "document",
      source: {
        type: "base64",
        media_type: "application/pdf",
        data: opts.pdfBase64.replace(/\s/g, ""),
      },
    });
  }
  content.push({ type: "text", text: opts.userText });

  const body = {
    model,
    // 16000, not SPEC §9's 8000: `thinking:{type:"adaptive"}` tokens count
    // against max_tokens, so 8000 can truncate Call 2 (verification) →
    // stop_reason "max_tokens" → throw. See INTEGRATION-NOTES §2.
    max_tokens: 16000,
    thinking: { type: "adaptive" },
    system: opts.system,
    messages: [{ role: "user", content }],
    output_config: { format: { type: "json_schema", schema: opts.schema } },
  };

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

  // 4xx/5xx (incl. 429/529) → throw so Trigger.dev retries with backoff.
  if (!res.ok) {
    throw new Error(`Anthropic API error (${res.status}): ${await res.text()}`);
  }

  const data = (await res.json()) as AnthropicResponse;

  if (data.stop_reason === "max_tokens") {
    throw new Error(
      "Anthropic response truncated (stop_reason=max_tokens) — increase max_tokens or retry."
    );
  }
  if (data.stop_reason === "refusal") {
    throw new Error("Anthropic refused the request (stop_reason=refusal).");
  }

  const textBlock = data.content.find(
    (b) => b.type === "text" && typeof b.text === "string"
  );
  if (!textBlock || !textBlock.text) {
    throw new Error("Anthropic response contained no text block to parse.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(textBlock.text);
  } catch (e) {
    throw new Error(
      `Failed to JSON.parse Anthropic response: ${
        (e as Error).message
      }. Raw start: ${textBlock.text.slice(0, 500)}`
    );
  }

  return opts.zod.parse(parsed);
}

// Call 1 — extract the confirmation content verbatim from the PDF.
export async function extract(pdfBase64: string): Promise<ExtractionResult> {
  return callClaude({
    system: EXTRACTION_SYSTEM,
    userText: EXTRACTION_USER,
    pdfBase64,
    schema: EXTRACTION_SCHEMA,
    zod: ExtractionZod,
  });
}

// Call 1b — match an extraction to one open PO (text only, no PDF).
export async function fallbackMatch(
  extraction: ExtractionResult,
  openOrders: FallbackCandidate[]
): Promise<FallbackMatchResult> {
  return callClaude({
    system: FALLBACK_SYSTEM,
    userText: buildFallbackUser(extraction, openOrders),
    schema: FALLBACK_SCHEMA,
    zod: FallbackZod,
  });
}

// Call 2 — verify the confirmation (PDF) against the ERP order (JSON).
export async function verify(
  pdfBase64: string,
  order: VerifyOrderInput
): Promise<VerificationResult> {
  const result = await callClaude({
    system: VERIFY_SYSTEM,
    userText: buildVerifyUser(order),
    pdfBase64,
    schema: VERIFY_SCHEMA,
    zod: VerificationZod,
  });
  // Plausibility gate: every ERP line covered exactly once, else throw → retry.
  assertLineCoverage(
    result,
    order.items.map((i) => i.line_no)
  );
  return result;
}
