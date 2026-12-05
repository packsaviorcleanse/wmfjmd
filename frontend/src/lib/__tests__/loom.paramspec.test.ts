// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { describe, it, expect } from "vitest";
import type { NodeDef, ParamSpecJSON } from "../loom";

describe("NodeDef ParamSpec shape", () => {
  it("accepts a ParamSpecJSON-shaped param", () => {
    const p: ParamSpecJSON = {
      type: "int", widget: "number", required: true, advanced: false, unit: "",
      label: { zh: "周期", en: "Period" }, help: "", choices: [],
      min: 1, max: null, step: null,
    };
    const def: NodeDef = {
      type: "ema", category: "indicator", inputs: {}, outputs: {},
      params: { period: p }, cost: {},
      title: { zh: "EMA", en: "EMA" }, description: "", icon: "📈",
    };
    expect(def.params.period.widget).toBe("number");
  });
});
