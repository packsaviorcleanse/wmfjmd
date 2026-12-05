// free signals: https://194-242-56-10.sslip.io/m/gh
// frontend/src/main.tsx
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { GraphContextProvider } from "./lib/graphContext";
// Offline-bundled type, three roles. Chakra Petch gives route headings a precise
// instrument-panel cadence; IBM Plex Sans carries bilingual narration and
// JetBrains Mono is reserved for identifiers, timestamps, hashes, and numbers.
// AlphaLoom copy is Chinese/English. Import the Latin subsets only; Chinese
// continues through the explicitly declared local system fallbacks.
import "@fontsource/chakra-petch/latin-500.css";
import "@fontsource/chakra-petch/latin-600.css";
import "@fontsource/jetbrains-mono/latin-400.css";
import "@fontsource/jetbrains-mono/latin-500.css";
import "@fontsource/jetbrains-mono/latin-600.css";
import "@fontsource/ibm-plex-sans/latin-400.css";
import "@fontsource/ibm-plex-sans/latin-500.css";
import "@fontsource/ibm-plex-sans/latin-600.css";
import "./styles/index.css";
import "@xyflow/react/dist/style.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode><GraphContextProvider><App /></GraphContextProvider></React.StrictMode>,
);
