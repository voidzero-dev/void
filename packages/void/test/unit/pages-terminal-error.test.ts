import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  showTerminalPageError,
  TERMINAL_PAGE_ERROR_ATTRIBUTE,
  terminalPageErrorDetail,
} from '../../src/pages/boundary-client.ts';

type FakeElement = {
  tagName: string;
  textContent: string;
  href?: string;
  attributes: Record<string, string>;
  children: Array<FakeElement>;
  style: Record<string, string>;
  setAttribute(name: string, value: string): void;
  appendChild(child: FakeElement): void;
};

function stubTerminalGlobals() {
  const body = { replaceChildren: vi.fn() };
  vi.stubGlobal('document', {
    body,
    createElement: (tagName: string): FakeElement => ({
      tagName,
      textContent: '',
      attributes: {},
      children: [],
      style: {},
      setAttribute(name, value) {
        this.attributes[name] = value;
      },
      appendChild(child) {
        this.children.push(child);
      },
    }),
  });
  vi.stubGlobal('window', {
    location: { href: 'http://localhost/users', origin: 'http://localhost' },
  });
  vi.stubGlobal('history', { state: null, replaceState: vi.fn() });
  return body;
}

function renderedScreen(body: { replaceChildren: ReturnType<typeof vi.fn> }): FakeElement {
  expect(body.replaceChildren).toHaveBeenCalledTimes(1);
  return body.replaceChildren.mock.calls[0][0] as FakeElement;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('terminalPageErrorDetail', () => {
  it('shows nothing outside dev', () => {
    expect(terminalPageErrorDetail(new Error('SECRET'), false)).toBeNull();
    expect(terminalPageErrorDetail(new Error('SECRET'), undefined)).toBeNull();
  });

  it('shows nothing in dev without a failure', () => {
    expect(terminalPageErrorDetail(undefined, true)).toBeNull();
    expect(terminalPageErrorDetail(null, true)).toBeNull();
  });

  it("shows an error's message and the stack below it in dev", () => {
    const error = new SyntaxError('Unexpected token');
    error.stack = 'SyntaxError: Unexpected token\n    at layout.tsx:3:1';
    expect(terminalPageErrorDetail(error, true)).toEqual({
      message: 'SyntaxError: Unexpected token',
      stack: '    at layout.tsx:3:1',
    });
  });

  it('names an error without a message or stack', () => {
    const error = new TypeError();
    error.stack = undefined;
    expect(terminalPageErrorDetail(error, true)).toEqual({ message: 'TypeError' });
  });

  it('shows thrown non-errors as text', () => {
    expect(terminalPageErrorDetail('layout failed', true)).toEqual({ message: 'layout failed' });
  });
});

describe('showTerminalPageError', () => {
  it('logs the failure and shows its message and stack in dev', () => {
    const body = stubTerminalGlobals();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const error = new TypeError('Failed to fetch dynamically imported module: /pages/layout.tsx');
    error.stack =
      'TypeError: Failed to fetch dynamically imported module: /pages/layout.tsx\n    at import';

    showTerminalPageError('/users', { error, dev: true });

    expect(log).toHaveBeenCalledWith(error);
    expect(log.mock.invocationCallOrder[0]).toBeLessThan(
      body.replaceChildren.mock.invocationCallOrder[0],
    );
    const screen = renderedScreen(body);
    expect(screen.attributes).toHaveProperty(TERMINAL_PAGE_ERROR_ATTRIBUTE);
    expect(screen.children.map((child) => [child.tagName, child.textContent])).toEqual([
      ['h1', 'Something went wrong'],
      ['p', 'TypeError: Failed to fetch dynamically imported module: /pages/layout.tsx'],
      ['pre', '    at import'],
      ['p', 'The page reloads when you save a fix.'],
      ['a', 'Try again'],
      ['a', 'Go home'],
    ]);
  });

  it('keeps recovery links usable for thrown values without a string representation', () => {
    const body = stubTerminalGlobals();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    showTerminalPageError('/users', { error: Object.create(null), dev: true });
    expect(
      renderedScreen(body)
        .children.filter((child) => child.tagName === 'a')
        .map((child) => child.href),
    ).toEqual(['http://localhost/users', '/']);
  });

  it('logs the failure but keeps it off the page in production', () => {
    const body = stubTerminalGlobals();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const error = new Error('SECRET_DATABASE_PASSWORD');

    showTerminalPageError('/users', { error });

    expect(log).toHaveBeenCalledWith(error);
    const screen = renderedScreen(body);
    expect(screen.children.map((child) => child.textContent)).toEqual([
      'Something went wrong',
      'Try again',
      'Go home',
    ]);
  });
});
