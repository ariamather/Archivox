import { createRoot } from "react-dom/client";
import { App } from "./App";
import { perf } from "./perf.ts";
import "./fonts.css";
import "./studio.css";

perf?.mark("coldStart");
perf?.checkpoint("coldStart");
createRoot(document.getElementById("root")!).render(<App />);
