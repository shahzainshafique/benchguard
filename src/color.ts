// Terminal colors, on only where they render: a real terminal or GitHub Actions
// logs. NO_COLOR and FORCE_COLOR=0 turn them off, per https://no-color.org.
function enabled(): boolean {
  if (process.env.NO_COLOR || process.env.FORCE_COLOR === "0") return false;
  return !!process.stdout.isTTY || !!process.env.FORCE_COLOR || !!process.env.GITHUB_ACTIONS;
}

const paint = (code: number) => (s: string): string =>
  enabled() ? `\x1b[${code}m${s}\x1b[0m` : s;

export const bold = paint(1);
export const dim = paint(2);
export const red = paint(31);
export const green = paint(32);
export const yellow = paint(33);
export const cyan = paint(36);
