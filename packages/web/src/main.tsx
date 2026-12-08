import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/700.css";
import "@azurity/pure-nerd-font/pure-nerd-font.css";
import "@xterm/xterm/css/xterm.css";
import { createRoot } from "react-dom/client";
import { App } from "./app/App.js";
import { initTheme } from "./theme/Theme.js";
import "./styles.css";

initTheme();
createRoot(document.getElementById("root")!).render(<App />);
