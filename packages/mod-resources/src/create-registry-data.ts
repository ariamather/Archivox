// Node requires JSON import attributes. Vite removes them from static imports
// when it serves these JSON files as JavaScript modules.
import rows from "./data/create-registry/create-1.20.1-6.0.8.json" with { type: "json" };
import colors from "./data/create-registry/create-color.json" with { type: "json" };

export { rows, colors };
