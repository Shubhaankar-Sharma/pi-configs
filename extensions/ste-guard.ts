import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// ste-guard.ts — measures assistant prose against the STE writing rules and
// feeds violations back into the next turn. Deterministic. No model judgment.
//
// Checks: sentence length, em-dashes, semicolons, and a banned filler list.
// The footer shows the last count. Violations append one correction line to
// the next turn's system prompt, so the model sees its own score.

const MAX_WORDS = 25;

const BANNED = [
  "essentially",
  "basically",
  "arguably",
  "fundamentally",
  "in order to",
  "the fact that",
  "leverage",
  "utilize",
  "delve",
  "nuanced",
  "robust",
  "seamless",
  "it's worth noting",
  "that said",
  "at the end of the day",
];

interface Audit {
  longSentences: number;
  worstWordCount: number;
  emDashes: number;
  semicolons: number;
  banned: string[];
}

function audit(text: string): Audit {
  // Strip code blocks, inline code, tables, and paths. Prose only.
  const prose = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/^\s*\|.*\|\s*$/gm, " ")
    .replace(/^\s*[-*+]\s+/gm, "");

  const sentences = prose
    .split(/(?<=[.!?])\s+|\n{2,}/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  let longSentences = 0;
  let worstWordCount = 0;
  for (const sentence of sentences) {
    const words = sentence.split(/\s+/).filter((w) => /\w/.test(w)).length;
    if (words > MAX_WORDS) longSentences++;
    if (words > worstWordCount) worstWordCount = words;
  }

  const lower = prose.toLowerCase();
  return {
    longSentences,
    worstWordCount,
    emDashes: (prose.match(/—/g) ?? []).length,
    semicolons: (prose.match(/;/g) ?? []).length,
    banned: BANNED.filter((word) => lower.includes(word)),
  };
}

function summarize(a: Audit): string | null {
  const parts: string[] = [];
  if (a.longSentences > 0) parts.push(`${a.longSentences} sentence(s) over ${MAX_WORDS} words (worst: ${a.worstWordCount})`);
  if (a.emDashes > 0) parts.push(`${a.emDashes} em-dash(es)`);
  if (a.semicolons > 0) parts.push(`${a.semicolons} semicolon(s)`);
  if (a.banned.length > 0) parts.push(`banned words: ${a.banned.join(", ")}`);
  return parts.length > 0 ? parts.join("; ") : null;
}

export default function (pi: ExtensionAPI) {
  let lastViolation: string | null = null;

  pi.on("agent_end", async (event, ctx) => {
    const messages = (event as { messages?: unknown[] }).messages ?? [];
    let text = "";
    for (const msg of messages as Array<{ role?: string; content?: unknown }>) {
      if (msg.role !== "assistant") continue;
      if (typeof msg.content === "string") text += `\n${msg.content}`;
      else if (Array.isArray(msg.content)) {
        for (const block of msg.content as Array<{ type?: string; text?: string }>) {
          if (block.type === "text" && block.text) text += `\n${block.text}`;
        }
      }
    }
    if (!text.trim()) return;

    lastViolation = summarize(audit(text));
    if (ctx.hasUI) {
      ctx.ui.setStatus("ste", lastViolation ? `STE: ${lastViolation.split(";")[0]}` : undefined);
    }
  });

  pi.on("before_agent_start", async (event) => {
    if (!lastViolation) return;
    const note =
      `STE CHECK (ste-guard, deterministic): your previous reply had ${lastViolation}. ` +
      `Rewrite style now: max ${MAX_WORDS} words per sentence, no em-dashes, no semicolons, ` +
      `no banned filler. Short sentences. Active voice. One idea per sentence.`;
    lastViolation = null;
    return {
      systemPrompt: `${(event as { systemPrompt?: string }).systemPrompt ?? ""}\n\n${note}`,
    };
  });
}
