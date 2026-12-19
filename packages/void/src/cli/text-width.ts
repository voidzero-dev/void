/** Column math for terminal tables: wide East Asian characters and emoji take two columns. */

/** Code point ranges a terminal draws two columns wide: East Asian scripts and emoji. */
const WIDE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x11_00, 0x11_5f],
  [0x2e_80, 0xa4_cf],
  [0xac_00, 0xd7_a3],
  [0xf9_00, 0xfa_ff],
  [0xfe_30, 0xfe_4f],
  [0xff_00, 0xff_60],
  [0xff_e0, 0xff_e6],
  [0x1_f3_00, 0x1_fa_ff],
  [0x2_00_00, 0x3_ff_fd],
];

function codePointWidth(code: number): number {
  return WIDE_RANGES.some(([start, end]) => code >= start && code <= end) ? 2 : 1;
}

/** Columns `text` takes in a terminal. Pass text without escape sequences. */
export function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    width += codePointWidth(char.codePointAt(0) ?? 0);
  }
  return width;
}

/** Cut `text` to `width` columns, ending with "…" when anything was dropped. */
export function fit(text: string, width: number): string {
  if (displayWidth(text) <= width) {
    return text;
  }
  let result = '';
  let used = 0;
  for (const char of text) {
    const next = codePointWidth(char.codePointAt(0) ?? 0);
    if (used + next > width - 1) {
      break;
    }
    result += char;
    used += next;
  }
  return `${result}…`;
}

/** Pad `text` with spaces to `width` columns. */
export function padEnd(text: string, width: number): string {
  return text + ' '.repeat(Math.max(0, width - displayWidth(text)));
}

/** One table row: cells padded to `widths`, right-aligned where `right` says, two spaces apart. */
export function tableRow(
  cells: ReadonlyArray<string>,
  widths: ReadonlyArray<number>,
  right: (index: number) => boolean,
): string {
  return cells
    .map((text, index) =>
      right(index)
        ? ' '.repeat(Math.max(0, widths[index] - displayWidth(text))) + text
        : padEnd(text, widths[index]),
    )
    .join('  ')
    .trimEnd();
}
