export const show = (value: unknown): string => {
  try {
    const ancestors: unknown[] = [];
    const out = JSON.stringify(value, function (this: any, _key: string, val: unknown) {
      if (typeof val === "bigint") return `${val}n`;
      if (typeof val === "object" && val !== null) {
        while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) {
          ancestors.pop();
        }
        if (ancestors.includes(val)) return "[Circular]";
        ancestors.push(val);
      }
      return val;
    });
    return out ?? String(value);
  } catch {
    return String(value);
  }
};
