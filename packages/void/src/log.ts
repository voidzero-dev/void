import pc from 'picocolors';

const tag = pc.bold(pc.blue('[void]'));

// Creating the formatter loads locale data, which costs over 10ms. Every build and
// dev start imports this module, but many never log, so create it on first use.
let timeFormat: Intl.DateTimeFormat | undefined;

let showTimestamp = true;

export function setShowTimestamp(value: boolean): void {
  showTimestamp = value;
}

function prefix(): string {
  if (!showTimestamp) {
    return tag;
  }
  timeFormat ??= new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  });
  return `${pc.dim(timeFormat.format())} ${tag}`;
}

export function voidLog(msg: string): void {
  console.log(`${prefix()} ${msg}`);
}

export function voidWarn(msg: string): void {
  console.log(`${prefix()} ${pc.yellow(msg)}`);
}

export function voidError(msg: string): void {
  console.log(`${prefix()} ${pc.red(msg)}`);
}
