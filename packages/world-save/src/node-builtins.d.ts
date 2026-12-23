// This workspace doesn't install @types/node. Declare the subset used by the Node-only sink.
declare module "node:fs/promises" {
  export function open(path: string, flag: "wx"): Promise<{
    write(bytes: Uint8Array, offset: number, length: number, position: number): Promise<{bytesWritten: number}>;
    close(): Promise<void>;
  }>;
  export function lstat(path: string): Promise<unknown>;
  export function mkdir(path: string): Promise<void>;
  export function mkdir(path: string, options: { recursive: true }): Promise<string | undefined>;
  export function mkdtemp(prefix: string): Promise<string>;
  export function writeFile(path: string, data: Uint8Array, options: { flag: "wx" }): Promise<void>;
  export function rename(from: string, to: string): Promise<void>;
  export function rmdir(path: string): Promise<void>;
  export function rm(path: string, options: { force: true; recursive: true }): Promise<void>;
}
declare module "node:process" {
  export const platform: string;
}
declare module "node:path" {
  export function dirname(path: string): string;
  export function join(...parts: string[]): string;
  export function resolve(path: string): string;
}
