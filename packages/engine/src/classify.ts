// AI gate: does this free item match what the user wants?
//
// Claude Haiku via OpenRouter's chat API: title + photo + the post's
// description. A JSON-schema response format pins the reply's shape; zod
// checks it on the way in. The model only scores the fit; the label comes from
// the score (>= wantScore), so the two can't contradict each other.
//
// Fails OPEN: on any error the verdict is 'want' (with `error` set) so a
// transient hiccup never silently drops a real find — an extra notification is
// cheap, a missed free couch is not. The caller decides whether to retry
// (`error.retryable`) and whether fail-open verdicts may still alert (see
// createFailureWindow), so a dead API key can't page everyone about everything.
import type { OpenRouter } from "@openrouter/sdk";
import type { ChatContentItems } from "@openrouter/sdk/models";
import { z } from "zod";

import { errorKind, isBadRequest, isRetryableOpenRouterError } from "./openrouter-errors";
import type { Verdict } from "./types";

/** The model the app uses for classification and the pickup draft (an OpenRouter alias that tracks the latest Haiku). */
export const CLASSIFIER_MODEL = "~anthropic/claude-haiku-latest";

/** Score at or above which an item is a 'want', i.e. alerts. Matches the scale in SYSTEM. */
export const DEFAULT_WANT_SCORE = 70;

const SYSTEM = `You filter free items for one person, who gets a phone alert for each good match. Given what they're looking for and a single item (title, photo, and the poster's description when available), score how well it fits.

score is 0-100 and measures the fit, never how sure you are: an obvious mismatch scores near 0.
- 90-100: exactly what they asked for, in good condition
- 70-89: a clear fit, worth an alert
- 40-69: a partial or doubtful fit, or too worn to be worth the trip
- 0-39: wrong category, junk, or not a fit

Read broad requests by their purpose. If they want things to resell, 70+ means it would plausibly sell used for $40 or more and is worth the pickup: known brands, working electronics, tools or appliances, solid furniture in good shape. "Could be resold" is not enough. Unless they ask for such things, score these below 70: broken, stained or incomplete items, used mattresses, building leftovers, scrap, consumables, generic low-value household items, and animals.

reason is under 12 words and says what decided the score.`;

const VerdictSchema = z.object({
  reason: z.string(),
  score: z.number(),
});

const RESPONSE_FORMAT = {
  type: "json_schema" as const,
  jsonSchema: {
    name: "verdict",
    strict: true,
    schema: {
      type: "object",
      properties: {
        reason: { type: "string", description: "under 12 words" },
        score: { type: "integer", description: "0-100: how well the item fits the request" },
      },
      required: ["reason", "score"],
      additionalProperties: false,
    },
  },
};

export type ClassifyInput = {
  title: string;
  imageUrl?: string | null;
  description?: string | null;
  preference: string;
};

export type Classifier = (input: ClassifyInput) => Promise<Verdict>;

/** Text of the first choice, whether the provider returned a string or content parts. */
export function chatText(content: string | ChatContentItems[] | null | undefined): string {
  if (typeof content === "string") return content;
  return (content ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

export function createClassifier(opts: {
  client: Pick<OpenRouter, "chat">;
  model?: string;
  /** Score at or above which the item is a 'want'. */
  wantScore?: number;
}): Classifier {
  const { client, model = CLASSIFIER_MODEL, wantScore = DEFAULT_WANT_SCORE } = opts;

  async function ask(input: ClassifyInput, withImage: boolean) {
    const content: ChatContentItems[] = [{ type: "text", text: userText(input) }];
    if (withImage && input.imageUrl) content.push({ type: "image_url", imageUrl: { url: input.imageUrl } });

    const res = await client.chat.send({
      chatRequest: {
        model,
        maxTokens: 256,
        stream: false,
        responseFormat: RESPONSE_FORMAT,
        messages: [
          { role: "system", content: SYSTEM },
          { role: "user", content },
        ],
      },
    });
    if (!("choices" in res)) throw new Error("unexpected streaming response");
    const text = chatText(res.choices[0]?.message.content);
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    return VerdictSchema.parse(JSON.parse(start >= 0 ? text.slice(start, end + 1) : text));
  }

  return async function classify(input) {
    try {
      let out: z.infer<typeof VerdictSchema>;
      try {
        out = await ask(input, true);
      } catch (err) {
        // A dead or unfetchable image URL is a 4xx; the text alone is still worth judging.
        if (input.imageUrl && isBadRequest(err)) out = await ask(input, false);
        else throw err;
      }
      const score = Math.min(100, Math.max(0, Math.round(out.score)));
      return {
        label: score >= wantScore ? "want" : "skip",
        score,
        reason: out.reason.slice(0, 140),
      };
    } catch (err) {
      const kind = errorKind(err);
      return {
        label: "want",
        score: 0,
        reason: `classification unavailable (${kind})`,
        error: { kind, retryable: isRetryableOpenRouterError(err) },
      };
    }
  };
}

function userText(i: ClassifyInput): string {
  const lines = [`What I want: ${i.preference}`, "", `Free item title: ${i.title}`];
  if (i.description) lines.push("", `Description from the post:\n${i.description}`);
  return lines.join("\n");
}
