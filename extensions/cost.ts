import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

interface UsageEntry {
  tokens: number;
  cost: number;
  cacheReadTokens: number;
  model: string;
  date: string;
}

// Model prices from ~/.pi/agent/models-store.json, keyed by model id
// suffix. Session entries use short ids like "kimi-k3"; the store uses
// full ids like "accounts/fireworks/models/kimi-k3".
interface ModelPrice {
  input: number;
  cacheRead: number;
}

function loadPrices(): Map<string, ModelPrice> {
  const prices = new Map<string, ModelPrice>();
  try {
    const storePath = path.join(os.homedir(), ".pi", "agent", "models-store.json");
    const store = JSON.parse(fs.readFileSync(storePath, "utf-8"));
    for (const provider of Object.values(store)) {
      const models = (provider as { models?: unknown }).models;
      const list = Array.isArray(models) ? models : Object.values(models ?? {});
      for (const m of list as Array<{ id?: string; cost?: { input?: number; cacheRead?: number } }>) {
        if (!m?.id || typeof m.cost?.input !== "number") continue;
        prices.set(m.id, { input: m.cost.input, cacheRead: m.cost.cacheRead ?? m.cost.input });
      }
    }
  } catch {}
  return prices;
}

function priceFor(prices: Map<string, ModelPrice>, model: string): ModelPrice | undefined {
  if (prices.has(model)) return prices.get(model);
  for (const [id, price] of prices) {
    if (id.endsWith(`/${model}`)) return price;
  }
  return undefined;
}

function extractUsage(filePath: string): UsageEntry[] {
  const entries: UsageEntry[] = [];

  try {
    const content = fs.readFileSync(filePath, "utf-8");

    for (const line of content.split("\n")) {
      if (!line.trim()) continue;

      try {
        const entry = JSON.parse(line);
        const totalTokens = entry.message?.usage?.totalTokens;

        if (
          entry.type !== "message" ||
          entry.message?.role !== "assistant" ||
          typeof totalTokens !== "number" ||
          totalTokens <= 0
        ) {
          continue;
        }

        const date =
          typeof entry.timestamp === "string"
            ? entry.timestamp.slice(0, 10)
            : path.basename(filePath).slice(0, 10);

        entries.push({
          tokens: totalTokens,
          cost: typeof entry.message?.usage?.cost?.total === "number" ? entry.message.usage.cost.total : 0,
          cacheReadTokens: typeof entry.message?.usage?.cacheRead === "number" ? entry.message.usage.cacheRead : 0,
          model: entry.message.model ?? "unknown",
          date,
        });
      } catch {}
    }
  } catch {}

  return entries;
}

function findJsonlFiles(dir: string): string[] {
  const files: string[] = [];

  try {
    if (!fs.existsSync(dir)) return files;

    const walk = (currentDir: string) => {
      for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
        const fullPath = path.join(currentDir, entry.name);
        if (entry.isDirectory()) walk(fullPath);
        else if (entry.name.endsWith(".jsonl")) files.push(fullPath);
      }
    };

    walk(dir);
  } catch {}

  return files;
}

function getCutoffDate(days: number): string {
  const date = new Date();
  date.setDate(date.getDate() - days);
  return date.toISOString().slice(0, 10);
}

function formatCompactNumber(value: number): string {
  const units = [
    { threshold: 1_000_000_000, suffix: "B" },
    { threshold: 1_000_000, suffix: "M" },
    { threshold: 1_000, suffix: "k" },
  ];

  for (const unit of units) {
    if (value < unit.threshold) continue;

    const scaled = value / unit.threshold;
    const decimals = scaled >= 100 ? 0 : 1;
    return `${scaled.toFixed(decimals).replace(/\.0$/, "")}${unit.suffix}`;
  }

  return Math.round(value).toString();
}

function formatPercent(value: number, total: number): string {
  if (total <= 0 || value <= 0) return "0%";

  const percent = (value / total) * 100;
  if (percent < 1) return "<1%";
  return `${Math.round(percent)}%`;
}

function renderBar(value: number, total: number, width = 20): string {
  if (total <= 0 || value <= 0) return "";
  const count = Math.max(1, Math.round((value / total) * width));
  return "█".repeat(count);
}

function formatProjectName(filePath: string): string {
  const dirName = path.basename(path.dirname(filePath));
  const project = dirName
    .replace(/^--/, "")
    .replace(/--$/, "")
    .replace(/^Users-[^-]+-/, "")
    .replace(/^home-[^-]+-/, "")
    .replace(/^code-/, "");

  return project || "other";
}

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return count === 1 ? singular : plural;
}

function truncateLabel(label: string, maxWidth = 40): string {
  if (label.length <= maxWidth) return label;
  return `${label.slice(0, maxWidth - 1)}…`;
}

function renderSection(title: string, rows: Array<[string, number]>, total: number): string[] {
  if (rows.length === 0 || total <= 0) return [];

  const formattedRows = rows.map(([label, value]) => ({
    label: truncateLabel(label),
    tokens: formatCompactNumber(value),
    percent: formatPercent(value, total),
    bar: renderBar(value, total),
  }));

  const labelWidth = Math.max(...formattedRows.map((row) => row.label.length));
  const tokenWidth = Math.max(...formattedRows.map((row) => row.tokens.length));
  const percentWidth = Math.max(...formattedRows.map((row) => row.percent.length));

  return [
    title,
    ...formattedRows.map(
      (row) =>
        `   ${row.label.padEnd(labelWidth)}  ${row.tokens.padStart(tokenWidth)}  ${row.percent.padStart(percentWidth)}  ${row.bar}`,
    ),
    "",
  ];
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("cost", {
    description: "Show token usage summary (default: 7 days). Usage: /cost [days]",
    handler: async (args, ctx) => {
      const days = args?.trim() ? parseInt(args.trim(), 10) : 7;
      if (isNaN(days) || days < 1) {
        ctx.ui.notify("Usage: /cost [days] — e.g. /cost 7", "error");
        return;
      }

      const cutoff = getCutoffDate(days);
      const sessionsDir = path.join(os.homedir(), ".pi", "agent", "sessions");
      const files = findJsonlFiles(sessionsDir);

      let totalTokens = 0;
      let totalCost = 0;
      let totalSessions = 0;
      const byDate: Record<string, number> = {};
      const byModel: Record<string, number> = {};
      const byProject: Record<string, number> = {};
      const costByModel: Record<string, number> = {};

      for (const filePath of files) {
        const entries = extractUsage(filePath).filter((entry) => entry.date >= cutoff);
        if (entries.length === 0) continue;

        totalSessions++;

        let sessionTokens = 0;
        for (const entry of entries) {
          sessionTokens += entry.tokens;
          totalCost += entry.cost;
          byDate[entry.date] = (byDate[entry.date] ?? 0) + entry.tokens;
          byModel[entry.model] = (byModel[entry.model] ?? 0) + entry.tokens;
          costByModel[entry.model] = (costByModel[entry.model] ?? 0) + entry.cost;
        }

        totalTokens += sessionTokens;
        const project = formatProjectName(filePath);
        byProject[project] = (byProject[project] ?? 0) + sessionTokens;
      }

      if (totalTokens === 0) {
        ctx.ui.notify(`No token usage found for the last ${days} days.`, "info");
        return;
      }

      // Cache savings: every cacheRead token would have been billed at
      // full input price without prompt caching. Savings per message:
      // cacheReadTokens x (input price - cacheRead price). Byte-stable
      // context (pack, shared briefs) is what drives this number up.
      const prices = loadPrices();
      let cacheSaved = 0;
      let cacheReadSum = 0;
      let pricedMessages = 0;
      for (const filePath of files) {
        for (const entry of extractUsage(filePath).filter((e) => e.date >= cutoff)) {
          if (entry.cacheReadTokens <= 0) continue;
          cacheReadSum += entry.cacheReadTokens;
          const price = priceFor(prices, entry.model);
          if (!price) continue;
          pricedMessages++;
          cacheSaved += (entry.cacheReadTokens * (price.input - price.cacheRead)) / 1_000_000;
        }
      }

      const costEntries = Object.entries(costByModel)
        .sort((left, right) => right[1] - left[1])
        .map(([model, cost]) => `${model}  $${cost.toFixed(2)}`);

      const cacheHitPct = totalTokens > 0 ? Math.round((cacheReadSum / totalTokens) * 100) : 0;

      const lines = [
        `🔢 Total: ${formatCompactNumber(totalTokens)} tokens, $${totalCost.toFixed(2)}  (${totalSessions} ${pluralize(totalSessions, "session")}, last ${days} days)`,
        `💾 Cache: ${formatCompactNumber(cacheReadSum)} cached reads (${cacheHitPct}% of tokens), saved ~$${cacheSaved.toFixed(2)}${pricedMessages === 0 ? " (no price data)" : ""}`,
        "",
        "💵 Cost by model:",
        ...costEntries.map((line) => `   ${line}`),
        "",
        ...renderSection(
          "📅 By date:",
          Object.entries(byDate).sort(([left], [right]) => left.localeCompare(right)),
          totalTokens,
        ),
        ...renderSection(
          "📁 By project:",
          Object.entries(byProject)
            .sort((left, right) => right[1] - left[1])
            .slice(0, 10),
          totalTokens,
        ),
        ...renderSection(
          "🤖 By model:",
          Object.entries(byModel).sort((left, right) => right[1] - left[1]),
          totalTokens,
        ),
      ];

      while (lines.at(-1) === "") lines.pop();
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
