// free signals: https://194-242-56-10.sslip.io/m/gh
export type InterfaceLanguage = "zh" | "en";

export function interfaceLocale(lang: InterfaceLanguage): string {
  return lang === "zh" ? "zh-CN" : "en-US";
}

export function formatDateTime(value: number | Date, lang: InterfaceLanguage): string {
  return new Date(value).toLocaleString(interfaceLocale(lang));
}

export function formatDate(value: number | Date, lang: InterfaceLanguage): string {
  return new Date(value).toLocaleDateString(interfaceLocale(lang));
}

export function formatTime(
  value: number | Date,
  lang: InterfaceLanguage,
  options?: Intl.DateTimeFormatOptions,
): string {
  return new Date(value).toLocaleTimeString(interfaceLocale(lang), options);
}

export function formatCount(value: number, lang: InterfaceLanguage): string {
  return new Intl.NumberFormat(interfaceLocale(lang), { maximumFractionDigits: 0 }).format(value);
}

const REAL_MARKET_EPOCH_MS = Date.UTC(2000, 0, 1);

/**
 * Old deterministic fixtures use an epoch-relative clock (0, 60_000, ...).
 * Presenting those values as dates in 1970 makes a synthetic coordinate look
 * like historical market evidence, so evidence surfaces label them explicitly.
 */
export function formatEvidenceMoment(value: number, lang: InterfaceLanguage): string {
  if (!Number.isFinite(value)) return "—";
  if (value >= 0 && value < REAL_MARKET_EPOCH_MS) {
    const totalMinutes = Math.floor(value / 60_000);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    const offset = hours > 0
      ? `${hours}${lang === "zh" ? "小时" : "h"}${minutes ? ` ${minutes}${lang === "zh" ? "分" : "m"}` : ""}`
      : `${minutes}${lang === "zh" ? "分" : "m"}`;
    return `${lang === "zh" ? "相对" : "relative"} T+${offset}`;
  }
  return formatDateTime(value, lang);
}
