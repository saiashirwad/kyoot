export const stringify = (value: unknown): string | undefined => {
  const ancestors: unknown[] = [];
  return JSON.stringify(value, function (this: any, _key: string, val: unknown) {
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
};

export const show = (value: unknown): string => stringify(value) ?? String(value);
