import { createRoot } from "react-dom/client";
import { App } from "./App";
import { perf } from "./perf.ts";
import { bindProjectDocumentStorage } from "./project/documentStorage.ts";
import "./fonts.css";
import "./studio.css";

perf?.mark("coldStart");
perf?.checkpoint("coldStart");
const root = document.getElementById("root")!;
void bindProjectDocumentStorage(root);
createRoot(root).render(<App />);
