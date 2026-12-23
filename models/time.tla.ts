import { showTime } from "../src/sim/format.ts";
let msText!:
  | "0"
  | "999"
  | "999.9999"
  | "1000"
  | "59999"
  | "59999.9999"
  | "60000"
  | "119999.9999"
  | "3599999"
  | "3599999.9999"
  | "3600000";
export const keep = () => {
  msText = msText;
};
export const secondsBelow60 = () => {
  const t = showTime(Number(msText));
  const s = /([\d.]+)s$/.exec(t);
  return t.endsWith("ms") ? parseFloat(t) < 1000 : s !== null && Number(s[1]) < 60;
};
