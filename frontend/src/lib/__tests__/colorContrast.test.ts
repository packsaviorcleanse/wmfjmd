import { describe, expect, it } from "vitest";
import { CATEGORY_TEXT_COLORS } from "../loom";

function luminance(hex: string): number {
  const channels = hex.slice(1).match(/.{2}/g)!.map((pair) => {
    const value = Number.parseInt(pair, 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrast(foreground: string, background: string): number {
  const light = Math.max(luminance(foreground), luminance(background));
  const dark = Math.min(luminance(foreground), luminance(background));
  return (light + 0.05) / (dark + 0.05);
}

describe("clearinghouse light-surface category inks", () => {
  it("keeps every node category heading at WCAG AA contrast on white", () => {
    for (const [category, color] of Object.entries(CATEGORY_TEXT_COLORS)) {
      expect(contrast(color, "#ffffff"), category).toBeGreaterThanOrEqual(4.5);
    }
  });
});
