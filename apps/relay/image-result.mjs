import { object } from "./schema.mjs";
import { promptTemplates } from "./catalog.mjs";

const signatures = {
  "image/png": bytes => bytes.startsWith("\x89PNG\r\n\x1a\n"),
  "image/jpeg": bytes => bytes.startsWith("\xff\xd8\xff"),
  "image/webp": bytes => bytes.startsWith("RIFF") && bytes.slice(8, 12) === "WEBP",
  "image/gif": bytes => bytes.startsWith("GIF87a") || bytes.startsWith("GIF89a"),
};

export function imageBytes(image, contract, limit) {
  if (!object(image) || !contract.mimes?.includes(image.mimeType) || typeof image.data !== "string") return;
  const { data, mimeType } = image;
  if (!data || data.length > Math.ceil(limit / 3) * 4 || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return;
  const decoded = atob(data);
  if (decoded.length <= limit && signatures[mimeType](decoded) && btoa(decoded.slice(-(decoded.length % 3 || 3))) === data.slice(-4)) return decoded.length;
}

export function matchesResult(binding, args, metadata) {
  const selected = binding?.find(({ when }) => !when || Object.hasOwn(args, when.field) === when.present);
  return !selected || Object.entries(selected.fields).every(([input, output]) =>
    !Object.hasOwn(args, input) || metadata[output] === args[input]);
}

export function imageCaption(id, contract) {
  return (contract.caption ?? promptTemplates.toolImage) + id;
}
