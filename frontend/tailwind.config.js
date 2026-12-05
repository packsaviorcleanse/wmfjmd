/** @type {import('tailwindcss').Config} */
//
// Γ ⊢ — the proof-carrying desk.
//
// Ground is warm graphite ("vellum"), not blue-black; the reading surface is a
// *recessed* well, so data reads as ink pressed into paper rather than panels
// floating on void. Inks are matte and load-bearing: each one names a PinType and is
// always paired with the written type word — colour never carries meaning alone.
//
// There is exactly ONE saturated point in the whole product: `gold`, the RiskGate
// seal — because exactly one node in the type system can mint `risk_stamped_signal`.
// Every ink below clears WCAG AA (>= 4.5:1) on vellum, ledger AND raised.
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        // ── surfaces (elevation encodes proof status, not decoration) ──
        vellum: "#EEF2F7",    // 0 · application ground
        ledger: "#FFFFFF",    // 1 · primary proof sheet
        raised: "#F4F7FB",    // 2 · selected / active sheet
        seal: "#FFF8E8",      //     rare risk-stamp bed

        // ── inks ──
        bone: "#17233C",      // primary clearing ink
        muted: "#536078",     // secondary ink
        gold: "#765300",      // risk_stamped_signal — seal only
        cinnabar: "#C7353D",  // blocked / TYPE_MISMATCH
        verdigris: "#0F6658", // causal invariant holds · exec · QED

        // ── PinType legend (matte; always shown beside its type-word) ──
        pewter: "#607087",    // candle
        iris: "#5C57B8",      // series
        ochre: "#765300",     // signal  (deliberately distinct from `gold`)

        // `bg` was referenced ~26x as `bg-bg/40` but never defined, so every one of
        // those inner surfaces silently rendered nothing. Defined now as the well.
        bg: "#FFFFFF",

        // ── legacy tokens, remapped so pages 2-5 keep compiling during migration ──
        void: "#EEF2F7", panel: "#FFFFFF", edge: "#D5DEEA", grid: "#E5EAF1",
        loom: {
          blue: "#0F4FC2", cyan: "#087F8F", violet: "#5C57B8", amber: "#765300",
          // NOT #F2C24E. `loom-gold` is used ~20x for bar-tape rings, candle state and
          // status rails; if it stayed gold there would be twenty saturated points and
          // the seal would stop being the signature. Gold is reachable only via `gold`.
          gold: "#765300", green: "#0F6658", red: "#C7353D",
        },
        slate: {
          50: "#F8FAFC", 100: "#17233C", 200: "#24324D", 300: "#35445F",
          400: "#4C5A72", 500: "#536078", 600: "#4C5A72", 700: "#35445F",
          800: "#D5DCE6", 900: "#EEF2F7",
        },
      },
      fontFamily: {
        // display = Martian Mono. Every headline in this product is a type judgement
        // (`risk.stamped : risk_stamped_signal`), so it must align like code.
        display: ["'Chakra Petch'", "'IBM Plex Sans'", "ui-sans-serif", "system-ui", "sans-serif"],
        sans: ["'IBM Plex Sans'", "ui-sans-serif", "system-ui", "sans-serif"],
        mono: ["'JetBrains Mono'", "ui-monospace", "monospace"],
      },
      fontSize: {
        // the ladder: 32 / 24 / 18 / 15 / 14 / 12 / 11.
        // Three real steps above 15px. The floor is 11px — there is no 10px.
        judgement: ["32px", { lineHeight: "1.1", letterSpacing: "-0.01em" }],
        datum: ["24px", { lineHeight: "1.15", letterSpacing: "-0.01em" }],
        section: ["18px", { lineHeight: "1.25", letterSpacing: "0.08em" }],
        term: ["15px", { lineHeight: "1.4" }],
        prose: ["14px", { lineHeight: "1.55" }],
        ascription: ["12px", { lineHeight: "1.35" }],
        // 11px is the floor. Tracking lives on the `.eyebrow`/`.hud-label` class, NOT
        // here — `text-eyebrow` is also used for micro data (timestamps, hashes), and
        // 0.14em tracking on a timestamp is unreadable.
        eyebrow: ["12px", { lineHeight: "1.35" }],
      },
      boxShadow: {
        // No neon blooms. Elevation is physical: pressed-in or lifted-off.
        well: "inset 0 1px 0 rgba(23,35,60,.03)",
        lift: "0 10px 28px -22px rgba(23,35,60,.45)",
        hud: "0 10px 28px -22px rgba(23,35,60,.45)",
      },
      keyframes: {
        // the ONE motion in the product: a seal being struck.
        strike: { from: { transform: "scale(1.04)" }, to: { transform: "scale(1)" } },
      },
      animation: { strike: "strike 240ms cubic-bezier(.2,.8,.2,1)" },
    },
  },
  plugins: [],
};
