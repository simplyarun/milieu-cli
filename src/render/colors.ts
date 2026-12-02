import { Chalk } from "chalk";

const palette = new Chalk({ level: 1 });

function colorEnabled(): boolean {
  if (process.env.NO_COLOR) return false;
  const force = process.env.FORCE_COLOR;
  if (force !== undefined) return force !== "0" && force !== "false";
  return Boolean(process.stdout.isTTY && process.env.TERM !== "dumb" && process.stdout.hasColors?.(16));
}

function style(render: (text: string) => string) {
  return (text: string) => colorEnabled() ? render(text) : text;
}

export const green = style(palette.green);
export const yellow = style(palette.yellow);
export const red = style(palette.red);
export const cyan = style(palette.cyan);
export const dim = style(palette.dim);
export const bold = style(palette.bold);
