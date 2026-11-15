import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, BarChart3, ChevronRight, Clock, Mic2, Sparkles } from "../icons";
import type {
  UsageConnectionSummary,
  UsageFeature,
  UsageRange,
  UsageStalledSummary,
  UsageSummary,
} from "../../types/electron";
import { requestOpenHistoryItem } from "../../utils/openHistoryItem";
import { cn } from "../lib/utils";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import {
  CONNECTION_COLORS,
  USAGE_METRICS,
  USAGE_RANGES,
  buildUsageChart,
  connectionName,
  connectionTag,
  dateOfDay,
  featureCounts,
  isSpeechConnection,
  sumTokens,
  type UsageChartModel,
  type UsageMetric,
} from "./aiUsageView";

const A = "insights.aiUsage";
// A burst of requests (a chat turn's steps) reloads the page once.
const RELOAD_THROTTLE_MS = 3000;
const CHART_WIDTH = 1000;
const CHART_HEIGHT = 140;
const KNOWN_CODES = new Set([
  "PROVIDER_RATE_LIMITED",
  "PROVIDER_QUOTA_EXHAUSTED",
  "PROVIDER_AUTH_FAILED",
  "PROVIDER_ACCESS_DENIED",
  "PROVIDER_TIMEOUT",
  "PROVIDER_UNAVAILABLE",
  "PROVIDER_UNREACHABLE",
  "PROVIDER_BAD_REQUEST",
  "PROVIDER_MODEL_NOT_FOUND",
  "PROVIDER_PAYLOAD_TOO_LARGE",
  "PROVIDER_ERROR",
  "OUTPUT_REJECTED",
  "OUTPUT_TRUNCATED",
  "OUTPUT_EMPTY",
  "CLEANUP_OUTPUT_INVALID",
  "STALLED",
]);

function useFormatters() {
  const { i18n } = useTranslation();
  const language = i18n.language;
  return useMemo(() => {
    const number = new Intl.NumberFormat(language);
    const compact = new Intl.NumberFormat(language, {
      notation: "compact",
      maximumFractionDigits: 1,
    });
    const minutes = new Intl.NumberFormat(language, {
      style: "unit",
      unit: "minute",
      unitDisplay: "short",
      maximumFractionDigits: 1,
    });
    const seconds = new Intl.NumberFormat(language, {
      style: "unit",
      unit: "second",
      unitDisplay: "short",
      maximumFractionDigits: 1,
    });
    const millis = new Intl.NumberFormat(language, {
      style: "unit",
      unit: "millisecond",
      unitDisplay: "short",
      maximumFractionDigits: 0,
    });
    const day = new Intl.DateTimeFormat(language, { month: "short", day: "numeric" });
    const longDay = new Intl.DateTimeFormat(language, {
      weekday: "short",
      month: "short",
      day: "numeric",
    });
    const when = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short" });
    const time = new Intl.DateTimeFormat(language, { timeStyle: "short" });
    const list = new Intl.ListFormat(language, { type: "conjunction" });
    const duration = (ms: number | null) =>
      ms === null ? "—" : ms < 1000 ? millis.format(ms) : seconds.format(ms / 1000);
    return {
      number: (value: number) => number.format(value),
      compact: (value: number) => compact.format(value),
      minutes: (ms: number) => minutes.format(ms / 60000),
      duration,
      /** A wait: seconds under a minute, else minutes. */
      elapsed: (ms: number) => (ms < 60000 ? duration(ms) : minutes.format(ms / 60000)),
      day: (value: string) => day.format(dateOfDay(value)),
      longDay: (value: string) => longDay.format(dateOfDay(value)),
      when: (ms: number) => when.format(new Date(ms)),
      time: (ms: number) => time.format(new Date(ms)),
      list: (items: string[]) => list.format(items),
    };
  }, [language]);
}

type Formatters = ReturnType<typeof useFormatters>;

/**
 * "N stalled dictations · X in total · left out of response times", or
 * requests when some weren't speech-to-text; null when none stalled.
 */
function useStalledText(format: Formatters) {
  const { t } = useTranslation();
  return useCallback(
    (stalled: UsageStalledSummary | undefined) =>
      stalled && stalled.operations > 0
        ? t(`${A}.stalled.${stalled.speech === stalled.operations ? "dictations" : "requests"}`, {
            count: stalled.operations,
            total: format.elapsed(stalled.totalMs),
          })
        : null,
    [t, format]
  );
}

function useCodeLabel() {
  const { t } = useTranslation();
  return useCallback(
    (code: string) =>
      KNOWN_CODES.has(code) ? t(`${A}.codes.${code}`) : t(`${A}.codes.other`, { code }),
    [t]
  );
}

function Tile({
  icon: Icon,
  label,
  value,
  detail,
  note = null,
  tone,
}: {
  icon: typeof BarChart3;
  label: string;
  value: string | null;
  detail: string | null;
  /** A second line under the detail, when there's something to add. */
  note?: string | null;
  tone?: "danger";
}) {
  return (
    <div className="rounded-xl border border-border/70 bg-card/70 p-4 dark:border-white/10">
      <div className="flex items-center gap-2 text-muted-foreground">
        <Icon size={14} />
        <span className="text-xs">{label}</span>
      </div>
      <p
        className={cn(
          "mt-3 text-2xl font-semibold tracking-tight tabular-nums",
          tone === "danger" ? "text-destructive" : "text-foreground"
        )}
      >
        {value ?? <Skeleton className="inline-block h-6 w-20 align-middle" />}
      </p>
      <p className="mt-1 text-[11px] text-muted-foreground/80">
        {detail ?? <Skeleton className="inline-block h-2.5 w-24 align-middle" />}
      </p>
      {note && (
        <p className="mt-0.5 text-[11px] text-muted-foreground/80" data-ai-usage-tile-note="">
          {note}
        </p>
      )}
    </div>
  );
}

function ConnectionLabel({
  connection,
  colorIndex,
}: {
  connection: Pick<UsageConnectionSummary, "provider" | "connectionRef" | "models">;
  colorIndex: number;
}) {
  const { t } = useTranslation();
  const tag = connectionTag(connection.connectionRef);
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span
        aria-hidden="true"
        className={cn(
          "inline-block size-2 shrink-0 rounded-full",
          CONNECTION_COLORS[colorIndex % CONNECTION_COLORS.length].bg
        )}
      />
      <span className="min-w-0">
        <span className="block truncate font-medium text-foreground">
          {connectionName(connection.provider, t)}
          {tag && <span className="ms-1 text-[11px] text-muted-foreground">#{tag}</span>}
        </span>
        {connection.models.length > 0 && (
          <span className="block truncate text-[11px] text-muted-foreground">
            {connection.models.join(", ")}
          </span>
        )}
      </span>
    </span>
  );
}

/** The by-day chart: stacked bars (minutes, requests) or per-connection lines (response time). */
function UsageChart({ summary, format }: { summary: UsageSummary; format: Formatters }) {
  const { t, i18n } = useTranslation();
  const [metric, setMetric] = useState<UsageMetric>("minutes");
  const model = useMemo(() => buildUsageChart(summary, metric), [summary, metric]);
  const [selected, setSelected] = useState<number | null>(null);
  const valueText = (value: number) =>
    metric === "minutes"
      ? format.minutes(value * 60000)
      : metric === "requests"
        ? format.number(Math.round(value))
        : format.duration(value * 1000);
  const metricLabel = t(`${A}.chart.metrics.${metric}`);
  const rtl = i18n.dir() === "rtl";
  const count = model.days.length;
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (count === 0) return;
    const forward = rtl ? "ArrowLeft" : "ArrowRight";
    const back = rtl ? "ArrowRight" : "ArrowLeft";
    let next: number | null = null;
    if (event.key === forward) next = Math.min(count - 1, (selected ?? -1) + 1);
    else if (event.key === back) next = Math.max(0, (selected ?? count) - 1);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = count - 1;
    if (next === null) return;
    event.preventDefault();
    setSelected(next);
  };
  const selectedDay = selected === null ? null : model.days[selected];
  const readout = selectedDay
    ? t(`${A}.chart.readout`, {
        date: format.longDay(selectedDay.day),
        value:
          metric === "responseTime"
            ? format.list(
                model.series
                  .filter((series) => selectedDay.values[series.key]?.observed != null)
                  .map(
                    (series) =>
                      `${connectionName(series.provider, t)} ${valueText(
                        selectedDay.values[series.key].observed as number
                      )}`
                  )
              ) || "—"
            : valueText(selectedDay.observedTotal) +
              (selectedDay.estimatedTotal > 0
                ? ` (+${valueText(selectedDay.estimatedTotal)} ${t(`${A}.chart.estimatedShort`)})`
                : ""),
      })
    : t(`${A}.chart.hint`);

  return (
    <section className="space-y-2" aria-labelledby="ai-usage-chart-title">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="ai-usage-chart-title" className="text-sm font-medium text-foreground">
          {t(`${A}.chart.title`)}
        </h2>
        <div
          role="group"
          aria-label={t(`${A}.chart.show`)}
          className="inline-flex overflow-hidden rounded-md border border-border/70 dark:border-white/10"
        >
          {USAGE_METRICS.map((item) => (
            <button
              key={item}
              type="button"
              aria-pressed={metric === item}
              data-ai-usage-metric={item}
              onClick={() => setMetric(item)}
              className={cn(
                "border-e border-border/70 px-2.5 py-1 text-[11px] last:border-e-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 dark:border-white/10",
                metric === item
                  ? "bg-muted text-foreground dark:bg-surface-raised"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              {t(`${A}.chart.metrics.${item}`)}
            </button>
          ))}
        </div>
      </div>
      <div className="rounded-xl border border-border/70 bg-card/70 px-3 py-2.5 dark:border-white/10">
        {!model.hasData ? (
          <p data-ai-usage-chart="empty" className="py-8 text-center text-xs text-muted-foreground">
            {t(`${A}.chart.empty`)}
          </p>
        ) : (
          <figure data-ai-usage-chart={metric} className="m-0">
            <div
              tabIndex={0}
              role="group"
              aria-label={t(`${A}.chart.label`, { metric: metricLabel })}
              aria-describedby="ai-usage-chart-readout"
              onKeyDown={onKeyDown}
              onBlur={() => setSelected(null)}
              onMouseLeave={() => setSelected(null)}
              className="relative rounded-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/40"
            >
              <span
                aria-hidden="true"
                className="absolute start-0 top-0 text-[10px] tabular-nums text-muted-foreground"
              >
                {valueText(model.max)}
              </span>
              <svg
                aria-hidden="true"
                viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
                preserveAspectRatio="none"
                className="block h-36 w-full rtl:-scale-x-100"
              >
                <defs>
                  <pattern
                    id="ai-usage-hatch"
                    width="6"
                    height="6"
                    patternUnits="userSpaceOnUse"
                    patternTransform="rotate(45)"
                  >
                    <rect width="6" height="6" className="fill-current opacity-15" />
                    <line x1="0" y1="0" x2="0" y2="6" strokeWidth="3" className="stroke-current" />
                  </pattern>
                </defs>
                <ChartShapes model={model} metric={metric} selected={selected} />
                {model.days.map((day, index) => (
                  <rect
                    key={day.day}
                    x={(index * CHART_WIDTH) / count}
                    y={0}
                    width={CHART_WIDTH / count}
                    height={CHART_HEIGHT}
                    fill="transparent"
                    onMouseEnter={() => setSelected(index)}
                  />
                ))}
              </svg>
            </div>
            <div
              aria-hidden="true"
              className="mt-1 flex justify-between text-[10px] tabular-nums text-muted-foreground"
            >
              <span>{format.day(model.days[0].day)}</span>
              <span>{format.day(model.days[count - 1].day)}</span>
            </div>
            <p
              id="ai-usage-chart-readout"
              aria-live="polite"
              data-ai-usage-readout=""
              className="mt-1 min-h-4 text-[11px] text-muted-foreground"
            >
              {readout}
            </p>
            <figcaption className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
              {model.series.map((series) => (
                <span
                  key={series.key}
                  data-ai-usage-legend={series.key}
                  className="inline-flex items-center gap-1.5"
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "inline-block size-2 rounded-sm",
                      CONNECTION_COLORS[series.colorIndex].bg
                    )}
                  />
                  {connectionName(series.provider, t)}
                  {connectionTag(series.connectionRef) &&
                    ` #${connectionTag(series.connectionRef)}`}
                </span>
              ))}
              {model.hasEstimate && (
                <span className="inline-flex items-center gap-1.5" data-ai-usage-legend="estimate">
                  <svg aria-hidden="true" width="10" height="10" className="text-muted-foreground">
                    <rect width="10" height="10" fill="url(#ai-usage-hatch)" />
                  </svg>
                  {t(`${A}.chart.estimated`)}
                </span>
              )}
              {metric === "responseTime" && (
                <span className="ms-auto">{t(`${A}.chart.medianNote`)}</span>
              )}
            </figcaption>
            <ChartTable model={model} metric={metric} valueText={valueText} format={format} />
          </figure>
        )}
      </div>
    </section>
  );
}

function ChartShapes({
  model,
  metric,
  selected,
}: {
  model: UsageChartModel;
  metric: UsageMetric;
  selected: number | null;
}) {
  const count = model.days.length;
  const top = model.max > 0 ? model.max * 1.1 : 1;
  const y = (value: number) => CHART_HEIGHT - (value / top) * CHART_HEIGHT;
  const slot = CHART_WIDTH / count;
  const gap = Math.min(4, slot * 0.25);
  if (metric === "responseTime") {
    return (
      <>
        {model.series.map((series) => {
          const points = model.days
            .map((day, index) => {
              const value = day.values[series.key]?.observed;
              return value == null ? null : `${index * slot + slot / 2},${y(value)}`;
            })
            .filter(Boolean);
          const color = CONNECTION_COLORS[series.colorIndex].text;
          return (
            <g key={series.key} className={color} data-ai-usage-series={series.key}>
              <polyline
                points={points.join(" ")}
                fill="none"
                strokeWidth={2}
                vectorEffect="non-scaling-stroke"
                className="stroke-current"
              />
              {points.map((point) => {
                const [cx, cy] = (point as string).split(",").map(Number);
                return <circle key={point} cx={cx} cy={cy} r={3} className="fill-current" />;
              })}
            </g>
          );
        })}
        {selected !== null && (
          <line
            x1={selected * slot + slot / 2}
            x2={selected * slot + slot / 2}
            y1={0}
            y2={CHART_HEIGHT}
            className="stroke-border"
            vectorEffect="non-scaling-stroke"
          />
        )}
      </>
    );
  }
  return (
    <>
      {model.days.map((day, index) => {
        let base = CHART_HEIGHT;
        const shapes = [];
        for (const series of model.series) {
          const value = day.values[series.key];
          if (!value) continue;
          const color = CONNECTION_COLORS[series.colorIndex].text;
          for (const [part, amount] of [
            ["observed", value.observed ?? 0],
            ["estimated", value.estimated],
          ] as const) {
            if (amount <= 0) continue;
            const height = CHART_HEIGHT - y(amount);
            shapes.push(
              <rect
                key={`${series.key}-${part}`}
                data-ai-usage-bar={part}
                className={cn(color, part === "observed" ? "fill-current" : undefined)}
                fill={part === "estimated" ? "url(#ai-usage-hatch)" : undefined}
                x={index * slot + gap / 2}
                y={base - height}
                width={Math.max(1, slot - gap)}
                height={height}
                opacity={selected === null || selected === index ? 1 : 0.55}
              />
            );
            base -= height;
          }
        }
        return <g key={day.day}>{shapes}</g>;
      })}
    </>
  );
}

function ChartTable({
  model,
  metric,
  valueText,
  format,
}: {
  model: UsageChartModel;
  metric: UsageMetric;
  valueText: (value: number) => string;
  format: Formatters;
}) {
  const { t } = useTranslation();
  return (
    <table className="sr-only" data-ai-usage-table="">
      <caption>
        {t(`${A}.chart.tableCaption`, { metric: t(`${A}.chart.metrics.${metric}`) })}
      </caption>
      <thead>
        <tr>
          <th scope="col">{t(`${A}.chart.day`)}</th>
          {model.series.map((series) => (
            <th key={series.key} scope="col">
              {connectionName(series.provider, t)}
              {connectionTag(series.connectionRef) && ` #${connectionTag(series.connectionRef)}`}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {model.days
          .filter((day) => Object.keys(day.values).length > 0)
          .map((day) => (
            <tr key={day.day}>
              <th scope="row">{format.longDay(day.day)}</th>
              {model.series.map((series) => {
                const value = day.values[series.key];
                if (!value) return <td key={series.key}>—</td>;
                const observed = value.observed === null ? "—" : valueText(value.observed);
                return (
                  <td key={series.key}>
                    {observed}
                    {value.estimated > 0 &&
                      ` (${t(`${A}.chart.estimatedValue`, { value: valueText(value.estimated) })})`}
                  </td>
                );
              })}
            </tr>
          ))}
      </tbody>
    </table>
  );
}

function ConnectionDetail({
  connection,
  format,
}: {
  connection: UsageConnectionSummary;
  format: Formatters;
}) {
  const { t } = useTranslation();
  const codeLabel = useCodeLabel();
  const stalledText = useStalledText(format);
  const features = featureCounts(connection);
  const problems = Object.entries(connection.problemsByCode);
  const stalled = stalledText(connection.stalled);
  return (
    <div className="grid gap-3 md:grid-cols-3" data-ai-usage-detail={connection.key}>
      <div className="rounded-lg border border-border/60 bg-background/40 p-3 dark:border-white/10">
        <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          {t(`${A}.detail.features`)}
        </h3>
        <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 text-xs">
          {features.map(({ feature, observed, estimated }) => (
            <Fragment key={feature}>
              <dt className="text-muted-foreground">{t(`${A}.features.${feature}`)}</dt>
              <dd className="text-end tabular-nums">
                {format.number(observed)}
                {estimated > 0 && (
                  <span className="ms-1 text-muted-foreground">
                    {t(`${A}.detail.estimatedCount`, { count: estimated })}
                  </span>
                )}
              </dd>
            </Fragment>
          ))}
        </dl>
      </div>
      <div className="rounded-lg border border-border/60 bg-background/40 p-3 dark:border-white/10">
        <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          {t(`${A}.detail.responseTimes`)}
        </h3>
        <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 text-xs">
          <dt className="text-muted-foreground">{t(`${A}.detail.median`)}</dt>
          <dd className="text-end tabular-nums">{format.duration(connection.medianMs)}</dd>
          <dt className="text-muted-foreground">{t(`${A}.detail.p95`)}</dt>
          <dd className="text-end tabular-nums">{format.duration(connection.p95Ms)}</dd>
          <dt className="text-muted-foreground">{t(`${A}.detail.slowest`)}</dt>
          <dd className="text-end tabular-nums">{format.duration(connection.slowestMs)}</dd>
          {connection.uploadMedianMs != null && (
            <>
              <dt className="text-muted-foreground">{t(`${A}.detail.uploadMedian`)}</dt>
              <dd className="text-end tabular-nums" data-ai-usage-upload-median="">
                {format.duration(connection.uploadMedianMs)}
              </dd>
            </>
          )}
          {connection.serverMedianMs != null && (
            <>
              <dt className="text-muted-foreground">{t(`${A}.detail.serverMedian`)}</dt>
              <dd className="text-end tabular-nums" data-ai-usage-server-median="">
                {format.duration(connection.serverMedianMs)}
              </dd>
            </>
          )}
          <dt className="text-muted-foreground">{t(`${A}.detail.busiest`)}</dt>
          <dd className="text-end tabular-nums">
            {connection.busiestMinute
              ? t(`${A}.detail.busiestValue`, {
                  count: connection.busiestMinute.requests,
                  time: format.when(connection.busiestMinute.at),
                })
              : "—"}
          </dd>
          {connection.requestsWithTokens > 0 && (
            <>
              <dt className="text-muted-foreground">{t(`${A}.detail.tokens`)}</dt>
              <dd className="text-end tabular-nums">
                {t(`${A}.detail.tokensValue`, {
                  input: format.compact(connection.tokens.input ?? 0),
                  output: format.compact(connection.tokens.output ?? 0),
                })}
              </dd>
            </>
          )}
        </dl>
        {connection.requests > 0 && !isSpeechConnection(connection) && (
          <p className="mt-2 text-[11px] text-muted-foreground">
            {t(`${A}.detail.tokensCoverage`, {
              withTokens: format.number(connection.requestsWithTokens),
              requests: format.number(connection.requests),
            })}
          </p>
        )}
        {stalled && (
          <p className="mt-2 text-[11px] text-muted-foreground" data-ai-usage-stalled="">
            {stalled}
          </p>
        )}
      </div>
      <div className="rounded-lg border border-border/60 bg-background/40 p-3 dark:border-white/10">
        <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          {t(`${A}.detail.problems`)}
        </h3>
        <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 text-xs">
          {problems.length === 0 && (
            <>
              <dt className="text-muted-foreground">{t(`${A}.detail.noProblems`)}</dt>
              <dd />
            </>
          )}
          {problems.map(([code, count]) => (
            <Fragment key={code}>
              <dt className="text-muted-foreground">{codeLabel(code)}</dt>
              <dd className="text-end tabular-nums">{format.number(count)}</dd>
            </Fragment>
          ))}
          <dt className="text-muted-foreground">{t(`${A}.detail.retries`)}</dt>
          <dd className="text-end tabular-nums">{format.number(connection.retries)}</dd>
          <dt className="text-muted-foreground">{t(`${A}.detail.cancelled`)}</dt>
          <dd className="text-end tabular-nums">{format.number(connection.cancelled)}</dd>
          <dt className="text-muted-foreground">{t(`${A}.detail.unknown`)}</dt>
          <dd className="text-end tabular-nums">{format.number(connection.unknown)}</dd>
        </dl>
      </div>
    </div>
  );
}

function ConnectionsTable({ summary, format }: { summary: UsageSummary; format: Formatters }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState<string | null>(null);
  const usage = (connection: UsageConnectionSummary) => {
    if (isSpeechConnection(connection)) {
      const estimated = connection.estimated.audioMs;
      return (
        format.minutes(connection.audioMs) +
        (estimated > 0
          ? ` · ${t(`${A}.chart.estimatedValue`, { value: format.minutes(estimated) })}`
          : "")
      );
    }
    const tokens = sumTokens(connection.tokens);
    return tokens === null ? "—" : t(`${A}.table.tokens`, { value: format.compact(tokens) });
  };
  return (
    <section className="space-y-2" aria-labelledby="ai-usage-table-title">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="ai-usage-table-title" className="text-sm font-medium text-foreground">
          {t(`${A}.table.title`)}
        </h2>
        <span className="text-[11px] text-muted-foreground">{t(`${A}.table.hint`)}</span>
      </div>
      <div className="overflow-x-auto rounded-xl border border-border/70 bg-card/70 dark:border-white/10">
        <table className="w-full text-xs" data-ai-usage-connections="">
          <thead>
            <tr className="border-b border-border/60 text-[11px] text-muted-foreground dark:border-white/10">
              <th scope="col" className="px-3 py-2 text-start font-medium">
                {t(`${A}.table.connection`)}
              </th>
              <th scope="col" className="px-3 py-2 text-start font-medium">
                {t(`${A}.table.usedBy`)}
              </th>
              <th scope="col" className="px-3 py-2 text-end font-medium">
                {t(`${A}.table.requests`)}
              </th>
              <th scope="col" className="px-3 py-2 text-end font-medium">
                {t(`${A}.table.usage`)}
              </th>
              <th scope="col" className="px-3 py-2 text-end font-medium">
                {t(`${A}.table.median`)}
              </th>
              <th scope="col" className="px-3 py-2 text-end font-medium">
                {t(`${A}.table.problems`)}
              </th>
            </tr>
          </thead>
          <tbody>
            {summary.connections.map((connection, index) => {
              const expanded = open === connection.key;
              const features = featureCounts(connection);
              return (
                <Fragment key={connection.key}>
                  <tr
                    data-ai-usage-row={connection.key}
                    className="border-b border-border/40 last:border-b-0 dark:border-white/5"
                  >
                    <td className="px-3 py-2">
                      <button
                        type="button"
                        aria-expanded={expanded}
                        aria-controls={`ai-usage-detail-${index}`}
                        onClick={() => setOpen(expanded ? null : connection.key)}
                        className="flex w-full min-w-0 items-center gap-2 rounded-sm text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                      >
                        <ChevronRight
                          size={12}
                          aria-hidden="true"
                          className={cn(
                            "shrink-0 text-muted-foreground transition-transform rtl:-scale-x-100",
                            expanded && "rotate-90 rtl:-rotate-90"
                          )}
                        />
                        <ConnectionLabel connection={connection} colorIndex={index} />
                      </button>
                    </td>
                    <td className="px-3 py-2 text-muted-foreground">
                      {format.list(
                        features.slice(0, 3).map(({ feature }) => t(`${A}.features.${feature}`))
                      )}
                    </td>
                    <td className="px-3 py-2 text-end tabular-nums">
                      {format.number(connection.requests)}
                      {connection.estimated.requests > 0 && (
                        <span className="block text-[11px] text-muted-foreground">
                          {t(`${A}.detail.estimatedCount`, {
                            count: connection.estimated.requests,
                          })}
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-end tabular-nums">{usage(connection)}</td>
                    <td className="px-3 py-2 text-end tabular-nums">
                      {format.duration(connection.medianMs)}
                    </td>
                    <td
                      className={cn(
                        "px-3 py-2 text-end tabular-nums",
                        connection.problems > 0 ? "text-destructive" : "text-muted-foreground"
                      )}
                    >
                      {connection.problems > 0 ? format.number(connection.problems) : "—"}
                    </td>
                  </tr>
                  {expanded && (
                    <tr
                      id={`ai-usage-detail-${index}`}
                      className="bg-muted/30 dark:bg-white/[0.03]"
                    >
                      <td colSpan={6} className="px-3 pb-3 pt-1">
                        <ConnectionDetail connection={connection} format={format} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function RecentProblems({ summary, format }: { summary: UsageSummary; format: Formatters }) {
  const { t } = useTranslation();
  const codeLabel = useCodeLabel();
  const colorOf = new Map(summary.connections.map((c, index) => [c.key, index]));
  return (
    <section className="space-y-2" aria-labelledby="ai-usage-problems-title">
      <h2 id="ai-usage-problems-title" className="text-sm font-medium text-foreground">
        {t(`${A}.problems.title`)}
      </h2>
      {summary.recentProblems.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-ai-usage-problems="none">
          {t(`${A}.problems.none`)}
        </p>
      ) : (
        <ul
          className="divide-y divide-border/40 rounded-xl border border-border/70 bg-card/70 dark:divide-white/5 dark:border-white/10"
          data-ai-usage-problems=""
        >
          {summary.recentProblems.map((problem, index) => (
            <li
              key={`${problem.at}-${index}`}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-xs"
            >
              <span className="w-36 shrink-0 tabular-nums text-muted-foreground">
                {format.when(problem.at)}
              </span>
              <span className="min-w-0 flex-1">
                <ConnectionLabel
                  connection={{
                    provider: problem.provider,
                    connectionRef: problem.connectionRef,
                    models: problem.model ? [problem.model] : [],
                  }}
                  colorIndex={colorOf.get(problem.key) ?? 0}
                />
              </span>
              <span className="text-muted-foreground">{t(`${A}.features.${problem.feature}`)}</span>
              <span className="font-medium text-destructive">
                {codeLabel(problem.code)}
                {problem.httpStatus !== null && (
                  <span className="ms-1 font-normal text-muted-foreground">
                    {t(`${A}.problems.http`, { status: problem.httpStatus })}
                  </span>
                )}
              </span>
              {problem.transcriptionId !== null && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-6 rounded-[6px] px-2 text-[11px]"
                  onClick={() => requestOpenHistoryItem(problem.transcriptionId as number)}
                >
                  {t(`${A}.problems.open`)}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Footer({ summary, format }: { summary: UsageSummary; format: Formatters }) {
  const { t } = useTranslation();
  const since = summary.coverage.observedSince;
  const notCounted = format.list(
    summary.coverage.notCovered.map((key) => t(`${A}.notCounted.${key}`))
  );
  return (
    <footer
      className="mt-2 space-y-1 border-t border-border/50 pt-3 text-[11px] leading-relaxed text-muted-foreground/90 dark:border-white/10"
      data-ai-usage-footer=""
    >
      <p>
        {since !== null
          ? t(`${A}.footer.recordedSince`, { date: format.when(since) })
          : t(`${A}.footer.recorded`)}
      </p>
      <p>{t(`${A}.footer.estimated`)}</p>
      {summary.tiles.modelRequests > 0 && (
        <p>
          {t(`${A}.footer.tokens`, {
            withTokens: format.number(summary.coverage.modelRequestsWithTokens),
            requests: format.number(summary.tiles.modelRequests),
          })}
        </p>
      )}
      <p data-ai-usage-footer-response-times="">
        {t(`${A}.footer.responseTimes`, {
          leftOut: format.number(summary.tiles.stalled?.leftOut ?? 0),
        })}
      </p>
      <p>{t(`${A}.footer.notCounted`, { list: notCounted })}</p>
    </footer>
  );
}

/**
 * Insights › AI usage: what this computer's AI connections did in a range,
 * from main's usage record (`usage-summary`). Loaded when the tab shows and
 * again, throttled, after main records something; nothing runs while the
 * tab or the window is hidden.
 */
export default function AiUsageTab({
  reloadThrottleMs = RELOAD_THROTTLE_MS,
}: {
  /** How soon after main records something the page reloads (tests shorten it). */
  reloadThrottleMs?: number;
} = {}) {
  const { t } = useTranslation();
  const format = useFormatters();
  const codeLabel = useCodeLabel();
  const stalledText = useStalledText(format);
  const [range, setRange] = useState<UsageRange>(30);
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [failed, setFailed] = useState(false);
  const requestRef = useRef(0);
  const lastLoadRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const staleRef = useRef(false);

  const load = useCallback(async () => {
    const request = ++requestRef.current;
    lastLoadRef.current = Date.now();
    staleRef.current = false;
    try {
      const reply = await window.electronAPI?.getUsageSummary?.({ range });
      if (request !== requestRef.current) return;
      if (!reply?.success) throw new Error("AI usage unavailable");
      setSummary(reply.summary);
      setFailed(false);
    } catch {
      if (request !== requestRef.current) return;
      setFailed(true);
    }
  }, [range]);

  useEffect(() => {
    setSummary(null);
    void load();
  }, [load]);

  // A write elsewhere: reload, at most every few seconds, and only while seen.
  useEffect(() => {
    const visible = () => typeof document === "undefined" || document.visibilityState !== "hidden";
    const schedule = () => {
      if (!visible()) {
        staleRef.current = true;
        return;
      }
      if (timerRef.current) return;
      const wait = Math.max(0, lastLoadRef.current + reloadThrottleMs - Date.now());
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        void load();
      }, wait);
    };
    const onVisibility = () => {
      if (visible() && staleRef.current) schedule();
    };
    const unsubscribe = window.electronAPI?.onUsageLedgerChanged?.(schedule);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      unsubscribe?.();
      document.removeEventListener("visibilitychange", onVisibility);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = null;
    };
  }, [load, reloadThrottleMs]);

  const tiles = summary?.tiles;
  const topFeatures = tiles
    ? (Object.entries(tiles.requestsByFeature) as Array<[UsageFeature, number]>)
        .filter(
          ([feature]) => !["recognition", "retranscribe", "fileTranscription"].includes(feature)
        )
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([feature, count]) => `${t(`${A}.features.${feature}`)} ${format.number(count)}`)
    : [];
  const tokenTotal =
    tiles && (tiles.tokens.input !== null || tiles.tokens.output !== null)
      ? (tiles.tokens.input ?? 0) + (tiles.tokens.output ?? 0)
      : null;
  const topProblems = tiles
    ? Object.entries(tiles.problemsByCode)
        .slice(0, 2)
        .map(([code, count]) => `${codeLabel(code)} ${format.number(count)}`)
    : [];
  const nothingYet =
    summary !== null && summary.coverage.observed === 0 && summary.coverage.inferred === 0;

  return (
    <div className="flex flex-col gap-5" data-ai-usage="">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-2xl text-xs leading-relaxed text-muted-foreground">{t(`${A}.lede`)}</p>
        <div
          role="group"
          aria-label={t(`${A}.range.label`)}
          className="inline-flex overflow-hidden rounded-md border border-border/70 dark:border-white/10"
        >
          {USAGE_RANGES.map((item) => (
            <button
              key={item}
              type="button"
              aria-pressed={range === item}
              data-ai-usage-range={item}
              onClick={() => setRange(item)}
              className={cn(
                "border-e border-border/70 px-2.5 py-1 text-[11px] last:border-e-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 dark:border-white/10",
                range === item
                  ? "bg-muted text-foreground dark:bg-surface-raised"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              {t(`${A}.range.${item}`)}
            </button>
          ))}
        </div>
      </div>

      {failed && !summary ? (
        <div className="flex flex-col items-center gap-3 rounded-lg border border-border bg-card/50 px-4 py-12 text-center">
          <p className="text-sm text-muted-foreground">{t(`${A}.loadError`)}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => void load()}>
            {t("common.retry")}
          </Button>
        </div>
      ) : (
        <>
          {!summary && (
            <p role="status" className="sr-only">
              {t("controlPanel.loading")}
            </p>
          )}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Tile
              icon={Mic2}
              label={t(`${A}.tiles.audio`)}
              value={tiles ? format.minutes(tiles.spokenMs) : null}
              detail={
                tiles
                  ? tiles.dictations > 0
                    ? t(`${A}.tiles.audioDetail`, {
                        count: tiles.dictations,
                        average: format.duration(tiles.spokenMs / tiles.dictations),
                      })
                    : t(`${A}.tiles.audioNone`)
                  : null
              }
            />
            <Tile
              icon={Sparkles}
              label={t(`${A}.tiles.requests`)}
              value={tiles ? format.number(tiles.modelRequests) : null}
              detail={
                tiles
                  ? topFeatures.length > 0
                    ? [
                        topFeatures.join(" · "),
                        ...(tokenTotal !== null
                          ? [t(`${A}.tiles.tokens`, { value: format.compact(tokenTotal) })]
                          : []),
                      ].join(" · ")
                    : t(`${A}.tiles.requestsNone`)
                  : null
              }
            />
            <Tile
              icon={AlertTriangle}
              label={t(`${A}.tiles.problems`)}
              value={tiles ? format.number(tiles.problems) : null}
              tone={tiles && tiles.problems > 0 ? "danger" : undefined}
              detail={
                tiles
                  ? topProblems.length > 0
                    ? topProblems.join(" · ")
                    : t(`${A}.tiles.problemsNone`)
                  : null
              }
              note={tiles ? stalledText(tiles.stalled) : null}
            />
            <Tile
              icon={Clock}
              label={t(`${A}.tiles.median`)}
              value={tiles ? format.duration(tiles.medianMs) : null}
              detail={
                tiles
                  ? tiles.medianMs === null
                    ? t(`${A}.tiles.medianNone`)
                    : t(`${A}.tiles.medianDetail`)
                  : null
              }
            />
          </div>

          {summary && summary.estimated.requests > 0 && (
            <div
              className="rounded-lg border border-dashed border-border px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground dark:border-white/15"
              data-ai-usage-estimate=""
            >
              <p className="font-medium text-foreground">{t(`${A}.estimate.title`)}</p>
              <p>
                {t(`${A}.estimate.body`, {
                  requests: t(`${A}.estimate.requests`, { count: summary.estimated.requests }),
                  minutes: format.minutes(summary.estimated.audioMs),
                })}
              </p>
            </div>
          )}

          {nothingYet ? (
            <div
              className="rounded-xl border border-border/70 bg-card/70 px-4 py-10 text-center dark:border-white/10"
              data-ai-usage-empty=""
            >
              <p className="text-sm font-medium text-foreground">{t(`${A}.emptyTitle`)}</p>
              <p className="mt-1 text-xs text-muted-foreground">{t(`${A}.emptyBody`)}</p>
            </div>
          ) : (
            summary && (
              <>
                <UsageChart summary={summary} format={format} />
                <ConnectionsTable summary={summary} format={format} />
                <RecentProblems summary={summary} format={format} />
              </>
            )
          )}
          {summary && <Footer summary={summary} format={format} />}
        </>
      )}
    </div>
  );
}
