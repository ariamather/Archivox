export type StudioSymbol = "grid" | "folder" | "upload" | "download" | "plus" | "erase" | "inspect" | "select" | "pan" | "undo" | "redo" | "history" | "layers" | "asset" | "panel-left" | "panel-right" | "chevron" | "slice" | "locate" | "workflow";

const paths: Record<StudioSymbol, string> = {
  grid: "M3 3h18v18H3z M3 9h18 M3 15h18 M9 3v18 M15 3v18",
  folder: "M3 7V5h7l2 2h9v12H3z",
  upload: "M12 16V4m-4 4 4-4 4 4M4 15v5a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-5",
  download: "M12 4v12m-4-4 4 4 4-4M4 17v3h16v-3",
  plus: "M12 5v14M5 12h14",
  erase: "m3 15 9-10h3l6 6-7 8H7zm5-6 9 8M14 19h7",
  inspect: "M3 12s3.6-6 9-6 9 6 9 6-3.6 6-9 6-9-6-9-6z M12 10v4m-2-2h4",
  select: "M4 10V4h6m4 0h6v6m0 4v6h-6m-4 0H4v-6",
  pan: "M12 3v18M3 12h18m-12-6 3-3 3 3m-6 12 3 3 3-3M6 9l-3 3 3 3m12-6 3 3-3 3",
  undo: "M9 6 4 11l5 5m-5-5h10a5 5 0 0 1 0 10h-2",
  redo: "m15 6 5 5-5 5m5-5H10a5 5 0 0 0 0 10h2",
  history: "M4 11a8 8 0 1 1 2.4 6.7M4 5v6h6m2-4v5l3 2",
  layers: "m3 8 9-5 9 5-9 5zM3 12l9 5 9-5M3 16l9 5 9-5",
  workflow: "M3 9h5v5H3z M16 3h5v5h-5z M16 16h5v5h-5z M8 11.5h3a2 2 0 0 0 2-2v-2a2 2 0 0 1 2-2h1 M11 11.5a2 2 0 0 1 2 2v3a2 2 0 0 0 2 2h1",
  asset: "m12 3 8 4.5v9L12 21l-8-4.5v-9zm-8 4.5L12 12l8-4.5M12 12v9",
  "panel-left": "M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zm5 0v16",
  "panel-right": "M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zm11 0v16",
  chevron: "m7 10 5 5 5-5",
  slice: "m3 9 9-5 9 5-9 5zM3 15l9 5 9-5M12 14v6",
  locate: "M12 3v5m0 8v5M3 12h5m8 0h5m-9 4a4 4 0 1 0 0-8 4 4 0 0 0 0 8z",
};

export function Icon({ name }: { name: StudioSymbol }) {
  return <svg className="studio-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}
