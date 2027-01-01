const formats = new Map<string, Intl.NumberFormat>();

function formatNumber(value: number, locale: string | undefined): string {
  const key = locale ?? "";
  let format = formats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(locale, { maximumFractionDigits: 1, useGrouping: false });
    formats.set(key, format);
  }
  return format.format(value);
}

// Callers pass `useFormattingLocale()` so the React Compiler re-formats on a language switch.
export function formatContextWindowTokens(
  value: number | null,
  locale: string | undefined,
): string {
  if (value === null || !Number.isFinite(value)) {
    return formatNumber(0, locale);
  }
  if (value < 1_000) {
    return formatNumber(Math.round(value), locale);
  }
  if (value < 10_000) {
    return `${formatNumber(Math.round(value / 100) / 10, locale)}k`;
  }
  if (value < 999_500) {
    return `${formatNumber(Math.round(value / 1_000), locale)}k`;
  }
  return `${formatNumber(Math.round(value / 100_000) / 10, locale)}m`;
}

export function contextBudget(usage: {
  readonly usedTokens: number;
  readonly maxTokens: number | null;
  /** The user's `contextBudgetTokens` setting. */
  readonly budgetTokens: number;
}) {
  const windowTokens = usage.maxTokens !== null && usage.maxTokens > 0 ? usage.maxTokens : null;
  const budgetTokens =
    windowTokens !== null ? Math.min(usage.budgetTokens, windowTokens) : usage.budgetTokens;
  const modelWindowTokens = windowTokens !== budgetTokens ? windowTokens : null;
  const usedPercentage = Math.min(100, (Math.max(0, usage.usedTokens) / budgetTokens) * 100);
  const tone =
    usedPercentage >= 80
      ? "error"
      : usedPercentage >= 65
        ? "high"
        : usedPercentage >= 50
          ? "warning"
          : "success";
  return { budgetTokens, modelWindowTokens, usedPercentage, tone } as const;
}
