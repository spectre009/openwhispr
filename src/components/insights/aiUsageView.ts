// Insights › AI usage: the summary's view model (pure, no React): connection
// names, the by-day chart's series and the numbers' formatting rules.

import type { UsageConnectionSummary, UsageFeature, UsageSummary } from "../../types/electron";

export type UsageMetric = "minutes" | "requests" | "responseTime";
export const USAGE_METRICS: readonly UsageMetric[] = ["minutes", "requests", "responseTime"];
export const USAGE_RANGES = [7, 30, 90, "month"] as const;

/** One color per connection, in the table's order (the chart and its legend share them). */
export const CONNECTION_COLORS = [
  { text: "text-sky-500", bg: "bg-sky-500" },
  { text: "text-emerald-500", bg: "bg-emerald-500" },
  { text: "text-violet-500", bg: "bg-violet-500" },
  { text: "text-amber-500", bg: "bg-amber-500" },
  { text: "text-rose-500", bg: "bg-rose-500" },
  { text: "text-teal-500", bg: "bg-teal-500" },
  { text: "text-fuchsia-500", bg: "bg-fuchsia-500" },
  { text: "text-lime-600", bg: "bg-lime-600" },
] as const;

// Brand names aren't translated; the generic ones are (insights.aiUsage.connections.*).
const BRAND_NAMES: Record<string, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  gemini: "Gemini",
  groq: "Groq",
  openrouter: "OpenRouter",
  mistral: "Mistral",
  xai: "xAI",
  deepgram: "Deepgram",
  assemblyai: "AssemblyAI",
  "azure-speech": "Azure Speech",
  tinfoil: "Tinfoil",
  corti: "Corti",
  copilot: "GitHub Copilot",
};

const GENERIC_NAMES: Record<string, string> = {
  custom: "custom",
  "self-hosted": "selfHosted",
  openwhispr: "cloud",
};

/** The brand name a provider shows as, or its translated generic name. */
export function connectionName(provider: string, t: (key: string) => string): string {
  if (BRAND_NAMES[provider]) return BRAND_NAMES[provider];
  return t(`insights.aiUsage.connections.${GENERIC_NAMES[provider] ?? "other"}`);
}

/** A short tag telling two endpoints of one kind apart: their hash's start, never a URL. */
export function connectionTag(connectionRef: string | null): string | null {
  const match = /^(?:endpoint|selfHosted):([0-9a-f]{8})$/.exec(connectionRef ?? "");
  return match ? match[1].slice(0, 4) : null;
}

const SPEECH_FEATURES: ReadonlySet<UsageFeature> = new Set([
  "recognition",
  "retranscribe",
  "fileTranscription",
]);

/** Whether a connection's usage reads as audio (speech-to-text) or as tokens. */
export function isSpeechConnection(connection: UsageConnectionSummary): boolean {
  const features = [
    ...Object.keys(connection.features.observed),
    ...Object.keys(connection.features.estimated),
  ] as UsageFeature[];
  return features.length > 0 && features.every((feature) => SPEECH_FEATURES.has(feature));
}

/** Features by how often they were used, recorded and estimated side by side. */
export function featureCounts(
  connection: Pick<UsageConnectionSummary, "features">
): Array<{ feature: UsageFeature; observed: number; estimated: number }> {
  const features = new Set([
    ...Object.keys(connection.features.observed),
    ...Object.keys(connection.features.estimated),
  ]) as Set<UsageFeature>;
  return [...features]
    .map((feature) => ({
      feature,
      observed: connection.features.observed[feature] ?? 0,
      estimated: connection.features.estimated[feature] ?? 0,
    }))
    .sort((a, b) => b.observed + b.estimated - (a.observed + a.estimated));
}

/** Input plus output tokens, or null when no request reported any. */
export function sumTokens(tokens: UsageConnectionSummary["tokens"]): number | null {
  if (tokens.input === null && tokens.output === null) return null;
  return (tokens.input ?? 0) + (tokens.output ?? 0);
}

export interface ChartSeries {
  key: string;
  colorIndex: number;
  provider: string;
  connectionRef: string | null;
}

export interface ChartDay {
  day: string;
  /** Per series key: what was recorded and what's estimated from History. */
  values: Record<string, { observed: number | null; estimated: number }>;
  observedTotal: number;
  estimatedTotal: number;
}

export interface UsageChartModel {
  days: ChartDay[];
  series: ChartSeries[];
  max: number;
  hasEstimate: boolean;
  hasData: boolean;
}

/**
 * The by-day chart: one bar per day stacked by connection (audio minutes or
 * requests; History's estimate as its own hatched part), or one point per day
 * and connection (the median response time, recorded requests only).
 */
export function buildUsageChart(summary: UsageSummary, metric: UsageMetric): UsageChartModel {
  const colorOf = new Map(summary.connections.map((c, index) => [c.key, index]));
  const byDay = new Map<string, UsageSummary["daily"]>();
  for (const row of summary.daily) {
    const list = byDay.get(row.day) ?? [];
    list.push(row);
    byDay.set(row.day, list);
  }
  const used = new Set<string>();
  let max = 0;
  let hasEstimate = false;
  const days: ChartDay[] = summary.range.days.map((day) => {
    const values: ChartDay["values"] = {};
    let observedTotal = 0;
    let estimatedTotal = 0;
    for (const row of byDay.get(day) ?? []) {
      let observed: number | null;
      let estimated = 0;
      if (metric === "minutes") {
        observed = row.audioMs / 60000;
        estimated = row.estimated.audioMs / 60000;
      } else if (metric === "requests") {
        observed = row.requests;
        estimated = row.estimated.requests;
      } else {
        observed = row.medianMs === null ? null : row.medianMs / 1000;
      }
      if ((observed ?? 0) <= 0 && estimated <= 0) continue;
      values[row.key] = { observed, estimated };
      used.add(row.key);
      if (metric === "responseTime") {
        max = Math.max(max, observed ?? 0);
      } else {
        observedTotal += observed ?? 0;
        estimatedTotal += estimated;
      }
      if (estimated > 0) hasEstimate = true;
    }
    if (metric !== "responseTime") max = Math.max(max, observedTotal + estimatedTotal);
    return { day, values, observedTotal, estimatedTotal };
  });
  const series = summary.connections
    .filter((connection) => used.has(connection.key))
    .map((connection) => ({
      key: connection.key,
      colorIndex: (colorOf.get(connection.key) ?? 0) % CONNECTION_COLORS.length,
      provider: connection.provider,
      connectionRef: connection.connectionRef,
    }));
  return { days, series, max, hasEstimate, hasData: used.size > 0 };
}

/** A local `YYYY-MM-DD` as the Date at its noon (so formatting never crosses a day). */
export function dateOfDay(day: string): Date {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(year, month - 1, date, 12);
}
