import "@xterm/xterm/css/xterm.css";
import { createRoot } from "react-dom/client";
import { App } from "./app/App.js";
import "./styles.css";

createRoot(document.getElementById("root")!).render(<App />);
