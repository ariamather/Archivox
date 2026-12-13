import type { ImageBinding, ResultPolicy } from "./catalog.mjs";
export function imageBytes(image: unknown, contract: Pick<ResultPolicy, "mimes">, limit: number): number | undefined;
export function matchesResult(binding: readonly ImageBinding[] | undefined, args: Record<string, unknown>, metadata: Record<string, unknown>): boolean;
export function imageCaption(id: string, contract: ResultPolicy): string;
