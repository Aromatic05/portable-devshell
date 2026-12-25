import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "@fontsource/jetbrains-mono/600.css";
import "@fontsource/jetbrains-mono/700.css";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { initTheme } from "./lib/theme.js";
import "./styles/tokens.css";
import "./styles/global.css";

initTheme();

const rootEl = document.getElementById("root");
if (rootEl !== null) {
    createRoot(rootEl).render(<App />);
}
