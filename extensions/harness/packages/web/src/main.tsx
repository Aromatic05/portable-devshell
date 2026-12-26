import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "@fontsource/jetbrains-mono/600.css";
import "@fontsource/jetbrains-mono/700.css";
import "./styles/tokens.css";
import "./styles/global.css";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { initLocale } from "./lib/i18n.js";
import { initTheme } from "./lib/theme.js";

initTheme();
initLocale();

const rootEl = document.getElementById("root");
if (rootEl !== null) {
    createRoot(rootEl).render(<App />);
}
