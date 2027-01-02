import { expect, it } from 'vite-plus/test';
import { portableFileName, readPortableFileName } from '../../src/shared/portable-file-name.ts';

it.each([
  ['/plain/ü b#c.html', '/plain/ü b#c.html'],
  ['/a?b*c.html', '/a%3Fb%2Ac.html'],
  [String.raw`/"a" <b>:c|d\e`, '/%22a%22 %3Cb%3E%3Ac%7Cd%5Ce'],
  // A `%` stays as it is, unless it would read as an escape.
  ['/100%.html', '/100%.html'],
  ['/a%20b', '/a%20b'],
  ['/a%25b', '/a%2525b'],
  ['/%3F', '/%253F'],
  ['/%25', '/%2525'],
  ['/%253F', '/%25253F'],
  ['/?%3F%2525', '/%3F%253F%252525'],
])('stores %s as %s and reads it back', (path, name) => {
  expect(portableFileName(path)).toBe(name);
  expect(readPortableFileName(name)).toBe(path);
});
