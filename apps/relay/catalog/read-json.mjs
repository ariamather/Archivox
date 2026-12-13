// JSON.parse checks syntax but accepts repeated keys. Scan the original tokens
// as well so an escaped spelling of a key cannot hide an overwritten entry.
export function readJson(source) {
  const value = JSON.parse(source);
  const token = /"(?:[^"\\]|\\.)*"|[{}:[\],]|[^\s{}:[\],]+/g;
  const tokens = source.matchAll(token);
  let next = tokens.next().value?.[0];
  const take = () => {
    const current = next;
    next = tokens.next().value?.[0];
    return current;
  };

  function scan() {
    const start = take();
    if (start === "[") {
      while (next !== "]") {
        scan();
        if (next === ",") take();
      }
      take();
    }
    if (start !== "{") return;
    const keys = new Set();
    while (next !== "}") {
      const key = JSON.parse(take());
      if (keys.has(key)) throw new Error(`Duplicate JSON key ${key}`);
      if (key === "__proto__") throw new Error(`Unsupported object key ${key}`);
      keys.add(key);
      take(); // colon
      scan();
      if (next === ",") take();
    }
    take();
  }

  scan();
  return value;
}
