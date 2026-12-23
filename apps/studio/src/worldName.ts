const maxStemBytes = 240;
const reservedDevice = /^(?:CON|PRN|AUX|NUL|(?:COM|LPT)[1-9¹²³])(?:\.|$)/i;
const utf8 = new TextEncoder();
const decodeUtf8 = new TextDecoder("utf-8", { ignoreBOM: true });

function truncateStem(name: string) {
  const bytes = new Uint8Array(maxStemBytes);
  const { written } = utf8.encodeInto(name, bytes);
  return decodeUtf8.decode(bytes.subarray(0, written)).replace(/[. ]+$/u, "");
}

/** Match the native world's portable directory rules without changing its in-game name. */
export function worldNameStem(title: string) {
  const name = title.replace(/[\p{Cc}<>:"/\\|?*]/gu, "_");
  const stem = truncateStem(name);
  if (/^\p{White_Space}*$/u.test(stem)) return "世界";
  return reservedDevice.test(stem) ? truncateStem(`_${stem}`) : stem;
}
