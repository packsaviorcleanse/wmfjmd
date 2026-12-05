import { describe, expect, it } from "vitest";
import { formatEvidenceMoment } from "../formatLocale";

describe("evidence time formatting", () => {
  it("labels deterministic fixture clocks as relative coordinates", () => {
    expect(formatEvidenceMoment(0, "en")).toBe("relative T+0m");
    expect(formatEvidenceMoment(18_000_000, "zh")).toBe("相对 T+5小时");
  });

  it("keeps real market timestamps as localized dates", () => {
    expect(formatEvidenceMoment(Date.UTC(2026, 0, 2), "en")).toContain("2026");
    expect(formatEvidenceMoment(Date.UTC(2026, 0, 2), "zh")).toContain("2026");
  });
});
