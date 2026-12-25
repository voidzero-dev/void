import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { applyClientHead } from '../../src/pages/head-client.ts';

/** A text node or comment between head tags. */
class HeadMarker {
  nextSibling: HeadNode | null = null;
  readonly nodeType: number;
  readonly nodeValue: string;

  constructor(nodeType: number, nodeValue: string) {
    this.nodeType = nodeType;
    this.nodeValue = nodeValue;
  }
}

const text = (value: string) => new HeadMarker(3, value);
const comment = (value: string) => new HeadMarker(8, value);

type HeadNode = HeadElement | HeadMarker;

class HeadElement {
  readonly nodeType = 1;
  readonly nodeValue = null;
  readonly tagName: string;
  nextSibling: HeadNode | null = null;
  nextElementSibling: HeadElement | null = null;
  removed = false;
  private readonly attrs = new Map<string, string>();
  private onRemove: ((el: HeadElement) => void) | null = null;

  constructor(tag: string, attrs: Record<string, string> = {}) {
    this.tagName = tag.toUpperCase();
    for (const [key, value] of Object.entries(attrs)) {
      this.setAttribute(key, value);
    }
  }

  get attributes(): Array<{ name: string; value: string }> {
    return Array.from(this.attrs, ([name, value]) => ({ name, value }));
  }

  // An HTML element lowercases attribute names, so `attributes` reports `crossorigin`.
  setAttribute(name: string, value: string): void {
    this.attrs.set(name.toLowerCase(), value);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name.toLowerCase()) ?? null;
  }

  remove(): void {
    this.removed = true;
    this.onRemove?.(this);
  }

  _setRemoveCallback(callback: (el: HeadElement) => void): void {
    this.onRemove = callback;
  }
}

function stubDocumentHead(initialNodes: Array<HeadNode> = []) {
  const nodes = [...initialNodes];
  // The elements in `nodes`, like `ParentNode.children`.
  const children: Array<HeadElement> = [];
  const syncSiblings = () => {
    children.splice(0, children.length, ...nodes.filter((node) => node instanceof HeadElement));
    for (let i = 0; i < nodes.length; i++) {
      nodes[i].nextSibling = nodes[i + 1] ?? null;
    }
    for (let i = 0; i < children.length; i++) {
      children[i].nextElementSibling = children[i + 1] ?? null;
    }
  };
  const removeChild = (el: HeadElement) => {
    const index = nodes.indexOf(el);
    if (index !== -1) {
      nodes.splice(index, 1);
      syncSiblings();
    }
  };
  syncSiblings();
  for (const child of children) {
    child._setRemoveCallback(removeChild);
  }

  const documentStub = {
    createElement: vi.fn((tag: string) => new HeadElement(tag)),
    head: {
      appendChild: vi.fn((el: HeadElement) => {
        removeChild(el);
        el._setRemoveCallback(removeChild);
        nodes.push(el);
        syncSiblings();
        return el;
      }),
      insertBefore: vi.fn((el: HeadElement, before: HeadNode | null) => {
        if (el === before) {
          return el;
        }
        removeChild(el);
        el._setRemoveCallback(removeChild);
        const index = before ? nodes.indexOf(before) : -1;
        if (index === -1) {
          nodes.push(el);
        } else {
          nodes.splice(index, 0, el);
        }
        syncSiblings();
        return el;
      }),
      querySelector: vi.fn((selector: string) => {
        if (selector !== '[data-void-head]') {
          return null;
        }
        return children.find((el) => !el.removed && el.getAttribute('data-void-head') !== null);
      }),
      querySelectorAll: vi.fn((selector: string) => {
        if (selector !== '[data-void-head]') {
          return [];
        }
        return children.filter((el) => !el.removed && el.getAttribute('data-void-head') !== null);
      }),
    },
    baseURI: 'https://app.test/',
    title: 'Initial',
  };

  vi.stubGlobal('document', documentStub);
  return { children, documentStub, nodes };
}

describe('head-client', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('preserves identical managed stylesheet and preload links on client head updates', () => {
    const stylesheet = new HeadElement('link', {
      'data-void-head': '',
      href: '/src/index.css',
      rel: 'stylesheet',
    });
    const font = new HeadElement('link', {
      as: 'font',
      crossorigin: 'anonymous',
      'data-void-head': '',
      href: '/fonts/SalesforceSans.woff2',
      rel: 'preload',
      type: 'font/woff2',
    });
    const staleMeta = new HeadElement('meta', {
      content: 'Old description',
      'data-void-head': '',
      name: 'description',
    });
    const { children, documentStub } = stubDocumentHead([stylesheet, font, staleMeta]);

    applyClientHead({
      title: 'Next',
      meta: [{ name: 'description', content: 'New description' }],
      link: [
        { rel: 'stylesheet', href: '/src/index.css' },
        {
          rel: 'preload',
          href: '/fonts/SalesforceSans.woff2',
          as: 'font',
          type: 'font/woff2',
          crossorigin: 'anonymous',
        },
      ],
    });

    expect(document.title).toBe('Next');
    expect(stylesheet.removed).toBe(false);
    expect(font.removed).toBe(false);
    expect(staleMeta.removed).toBe(true);
    expect(children).toContain(stylesheet);
    expect(children).toContain(font);
    expect(children).not.toContain(staleMeta);
    expect(documentStub.createElement).toHaveBeenCalledTimes(1);
    expect(documentStub.createElement).toHaveBeenCalledWith('meta');
    expect(documentStub.head.insertBefore).toHaveBeenCalledWith(
      expect.objectContaining({
        tagName: 'META',
      }),
      stylesheet,
    );
    expect(children.map((el) => el.tagName)).toEqual(['META', 'LINK', 'LINK']);
    expect(children.map((el) => el.getAttribute('href') ?? el.getAttribute('content'))).toEqual([
      'New description',
      '/src/index.css',
      '/fonts/SalesforceSans.woff2',
    ]);
  });

  it('leaves unchanged tags in place when line breaks separate them', () => {
    const managed = (tag: string, attrs: Record<string, string>) =>
      new HeadElement(tag, { 'data-void-head': '', ...attrs });
    const description = managed('meta', { name: 'description', content: 'App' });
    const canonical = managed('link', { rel: 'canonical', href: '/one' });
    const font = managed('link', { rel: 'preload', href: '/body.woff2', as: 'font' });
    const icon = managed('link', { rel: 'icon', href: '/favicon.ico' });
    const { children, documentStub } = stubDocumentHead([
      description,
      text('\n'),
      canonical,
      text('\n'),
      font,
      text('\n'),
      icon,
    ]);

    applyClientHead({
      meta: [{ name: 'description', content: 'App' }],
      link: [
        { rel: 'canonical', href: '/two' },
        { rel: 'preload', href: '/body.woff2', as: 'font' },
        { rel: 'icon', href: '/favicon.ico' },
      ],
    });

    // Only the new canonical is inserted: moving the font link would start its preload again.
    expect(documentStub.head.insertBefore).toHaveBeenCalledTimes(1);
    expect(canonical.removed).toBe(true);
    expect(children).toEqual([description, expect.any(HeadElement), font, icon]);
    expect(children[1].getAttribute('href')).toBe('/two');
  });

  it.each([
    ['a hydration comment', comment('[')],
    ['an empty text node', text('')],
    ['a line break', text('\n')],
  ])('inserts a new tag before %s that opens a framework range', (_name, open) => {
    const description = new HeadElement('meta', {
      'data-void-head': '',
      name: 'description',
      content: 'App',
    });
    const childMeta = new HeadElement('meta', { name: 'child', content: 'shown' });
    const { nodes } = stubDocumentHead([description, open, childMeta]);

    applyClientHead({
      meta: [{ name: 'description', content: 'App' }],
      link: [{ rel: 'stylesheet', href: '/parent.css' }],
    });

    // Inside the range, the framework would remove the stylesheet along with its own tags.
    expect(nodes).toEqual([description, expect.any(HeadElement), open, childMeta]);
    expect((nodes[1] as HeadElement).getAttribute('href')).toBe('/parent.css');
  });

  it.each([
    ['a relative stylesheet', { rel: 'stylesheet', href: './theme.css' }],
    [
      'a relative responsive preload',
      { rel: 'preload', as: 'image', href: '', imagesrcset: '/a.png 1x,b.png 2x' },
    ],
  ])('replaces %s only when a navigation changes its resolved URL', (_name, link) => {
    const { children, documentStub } = stubDocumentHead();
    documentStub.baseURI = 'https://app.test/a/one';
    applyClientHead({ link: [link] });
    const [loaded] = children;

    documentStub.baseURI = 'https://app.test/a/two?q=1';
    applyClientHead({ link: [link] });
    expect(children).toEqual([loaded]);
    expect(children[0]).toBe(loaded);

    documentStub.baseURI = 'https://app.test/b/one';
    applyClientHead({ link: [link] });
    expect(loaded.removed).toBe(true);
    expect(children).toHaveLength(1);
    expect(children[0]).not.toBe(loaded);
  });

  it('puts new tags where the managed tags were when none of them survive', () => {
    const managed = (tag: string, attrs: Record<string, string>) =>
      new HeadElement(tag, { 'data-void-head': '', ...attrs });
    const viewport = new HeadElement('meta', { name: 'viewport' });
    const description = managed('meta', { name: 'description', content: 'One' });
    const theme = managed('link', { rel: 'stylesheet', href: '/one.css' });
    const open = comment('[');
    const layout = new HeadElement('link', { rel: 'stylesheet', href: '/layout.css' });
    const { children, nodes } = stubDocumentHead([viewport, description, theme, open, layout]);

    applyClientHead({
      meta: [{ name: 'description', content: 'Two' }],
      link: [{ rel: 'stylesheet', href: '/two.css' }],
    });

    // The layout's stylesheet still comes last, so its rules win as they do on a full load.
    expect(children.map((el) => el.getAttribute('href') ?? el.getAttribute('content'))).toEqual([
      null,
      'Two',
      '/two.css',
      '/layout.css',
    ]);
    expect(nodes.indexOf(open)).toBe(3);
  });

  it('keeps absolute links when a navigation changes the directory', () => {
    const { children, documentStub } = stubDocumentHead();
    const link = [
      { rel: 'stylesheet', href: '/app.css' },
      { rel: 'preload', as: 'image', href: '/a.png', imagesrcset: '/a.png 1x, /b.png 2x' },
    ];
    documentStub.baseURI = 'https://app.test/a/one';
    applyClientHead({ link });
    const loaded = [...children];

    documentStub.baseURI = 'https://app.test/b/one';
    applyClientHead({ link });
    expect(loaded.some((el) => el.removed)).toBe(false);
  });

  it('reorders reused managed tags to match the next head descriptor', () => {
    const stylesheetA = new HeadElement('link', {
      'data-void-head': '',
      href: '/a.css',
      rel: 'stylesheet',
    });
    const stylesheetB = new HeadElement('link', {
      'data-void-head': '',
      href: '/b.css',
      rel: 'stylesheet',
    });
    const { children, documentStub } = stubDocumentHead([stylesheetB, stylesheetA]);

    applyClientHead({
      link: [
        { rel: 'stylesheet', href: '/a.css' },
        { rel: 'stylesheet', href: '/b.css' },
      ],
    });

    expect(stylesheetA.removed).toBe(false);
    expect(stylesheetB.removed).toBe(false);
    expect(documentStub.createElement).not.toHaveBeenCalled();
    expect(children).toEqual([stylesheetA, stylesheetB]);
  });

  it('inserts new managed tags in descriptor order before reused following tags', () => {
    const stylesheetB = new HeadElement('link', {
      'data-void-head': '',
      href: '/b.css',
      rel: 'stylesheet',
    });
    const { children, documentStub } = stubDocumentHead([stylesheetB]);

    applyClientHead({
      link: [
        { rel: 'stylesheet', href: '/a.css' },
        { rel: 'stylesheet', href: '/b.css' },
      ],
    });

    expect(stylesheetB.removed).toBe(false);
    expect(documentStub.createElement).toHaveBeenCalledTimes(1);
    expect(documentStub.head.insertBefore).toHaveBeenCalledWith(
      expect.objectContaining({
        tagName: 'LINK',
      }),
      stylesheetB,
    );
    expect(children.map((el) => el.getAttribute('href'))).toEqual(['/a.css', '/b.css']);
  });

  it('removes managed links that are no longer present in the next head', () => {
    const staleStylesheet = new HeadElement('link', {
      'data-void-head': '',
      href: '/old.css',
      rel: 'stylesheet',
    });
    const { children } = stubDocumentHead([staleStylesheet]);

    applyClientHead({ title: 'No links' });

    expect(staleStylesheet.removed).toBe(true);
    expect(children).toEqual([]);
  });

  it('clears document.title when the next head does not set a title', () => {
    stubDocumentHead();
    document.title = 'Previous Title';

    applyClientHead({ link: [{ rel: 'stylesheet', href: '/a.css' }] });

    expect(document.title).toBe('');
  });

  it('clears document.title when the next head is undefined', () => {
    stubDocumentHead();
    document.title = 'Previous Title';

    applyClientHead(undefined);

    expect(document.title).toBe('');
  });

  it('does not preserve tags whose attributes only match through signature delimiters', () => {
    const staleStylesheet = new HeadElement('link', {
      'data-void-head': '',
      href: '/style.css?theme=dark&media=print',
      rel: 'stylesheet',
    });
    const { children, documentStub } = stubDocumentHead([staleStylesheet]);

    applyClientHead({
      link: [
        {
          rel: 'stylesheet',
          href: '/style.css?theme=dark',
          media: 'print',
        },
      ],
    });

    expect(staleStylesheet.removed).toBe(true);
    expect(children).not.toContain(staleStylesheet);
    expect(documentStub.createElement).toHaveBeenCalledWith('link');
    expect(documentStub.head.insertBefore).toHaveBeenCalledTimes(1);
    const nextStylesheet = children[0];
    expect(nextStylesheet.getAttribute('href')).toBe('/style.css?theme=dark');
    expect(nextStylesheet.getAttribute('media')).toBe('print');
  });
});

describe('client head overrides', () => {
  type HeadClient = typeof import('../../src/pages/head-client.ts');

  // The overrides live in module state, so each case starts from a fresh module.
  async function loadHeadClient(): Promise<HeadClient> {
    vi.resetModules();
    return import('../../src/pages/head-client.ts');
  }

  const configIcons = [
    { rel: 'icon', href: '/favicon.ico', sizes: '48x48' },
    { rel: 'icon', type: 'image/svg+xml', href: '/app.svg' },
  ];

  const pageHead = (title: string, description: string) => ({
    title: `${title} · App`,
    titleTemplate: '%s · App',
    meta: [{ name: 'description', content: description }],
    link: [{ rel: 'stylesheet', href: '/app.css' }, ...configIcons],
  });

  const live = (children: Array<HeadElement>) =>
    children.filter((el) => !el.removed && el.getAttribute('data-void-head') !== null);
  const hrefs = (children: Array<HeadElement>, rel: string) =>
    live(children)
      .filter((el) => el.getAttribute('rel') === rel)
      .map((el) => el.getAttribute('href'));
  const metaContent = (children: Array<HeadElement>, name: string) =>
    live(children)
      .filter((el) => el.getAttribute('name') === name)
      .map((el) => el.getAttribute('content'));

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('replaces the loader title and same-rel links, and restores them on dispose', async () => {
    const { applyClientHead, addClientHead } = await loadHeadClient();
    const { children } = stubDocumentHead();
    applyClientHead(pageHead('~ada', 'Profile'));
    const stylesheet = live(children).find((el) => el.getAttribute('rel') === 'stylesheet');

    const entry = addClientHead({
      title: '~ada · Ada Lovelace',
      link: [{ rel: 'icon', href: '/avatars/ada.png' }],
    });

    expect(document.title).toBe('~ada · Ada Lovelace · App');
    expect(hrefs(children, 'icon')).toEqual(['/avatars/ada.png']);
    expect(hrefs(children, 'stylesheet')).toEqual(['/app.css']);
    expect(stylesheet?.removed).toBe(false);

    entry.dispose();

    expect(document.title).toBe('~ada · App');
    expect(hrefs(children, 'icon')).toEqual(['/favicon.ico', '/app.svg']);
    expect(stylesheet?.removed).toBe(false);
  });

  it('uses the title as written when an override drops the template', async () => {
    const { applyClientHead, addClientHead } = await loadHeadClient();
    stubDocumentHead();
    applyClientHead(pageHead('Home', 'Home'));

    addClientHead({ title: 'Inbox (3)', titleTemplate: '' });

    expect(document.title).toBe('Inbox (3)');
  });

  it('wraps the current title from outside with a titleTemplate that has no title', async () => {
    const { applyClientHead, addClientHead } = await loadHeadClient();
    stubDocumentHead();
    applyClientHead(pageHead('About', 'About'));

    const unread = addClientHead({ titleTemplate: '(3) %s' });
    expect(document.title).toBe('(3) About · App');

    // A title from another override still gets the page's template, inside the prefix.
    const inbox = addClientHead({ title: 'Inbox' });
    expect(document.title).toBe('(3) Inbox · App');
    inbox.dispose();

    unread.update({ titleTemplate: '(4) %s' });
    expect(document.title).toBe('(4) About · App');

    // A navigation's title is wrapped again; a default title arrives already resolved.
    applyClientHead({ title: 'App', titleTemplate: '%s · App' });
    expect(document.title).toBe('(4) App');

    unread.dispose();
    expect(document.title).toBe('App');
  });

  it('replaces meta by name or property and keeps the rest', async () => {
    const { applyClientHead, addClientHead } = await loadHeadClient();
    const { children } = stubDocumentHead();
    applyClientHead({
      meta: [
        { name: 'description', content: 'Loader' },
        { property: 'og:title', content: 'Loader' },
        { name: 'robots', content: 'noindex' },
      ],
    });

    addClientHead({
      meta: [
        { name: 'description', content: 'Client' },
        { property: 'og:title', content: 'Client' },
      ],
    });

    expect(metaContent(children, 'description')).toEqual(['Client']);
    expect(metaContent(children, 'robots')).toEqual(['noindex']);
    expect(
      live(children)
        .filter((el) => el.getAttribute('property') === 'og:title')
        .map((el) => el.getAttribute('content')),
    ).toEqual(['Client']);
  });

  it('merges overrides in order, the later one winning', async () => {
    const { applyClientHead, addClientHead, clientHeadOrder } = await loadHeadClient();
    const { children } = stubDocumentHead();
    applyClientHead(pageHead('Page', 'Loader'));

    const parentOrder = clientHeadOrder();
    const childOrder = clientHeadOrder();
    // A child's effect runs before its parent's, but its render-time order still wins.
    const child = addClientHead(
      { title: 'Child', link: [{ rel: 'icon', href: '/child.png' }] },
      childOrder,
    );
    const parent = addClientHead(
      {
        title: 'Parent',
        meta: [{ name: 'description', content: 'Parent' }],
        link: [{ rel: 'icon', href: '/parent.png' }],
      },
      parentOrder,
    );

    expect(document.title).toBe('Child · App');
    expect(hrefs(children, 'icon')).toEqual(['/child.png']);
    expect(metaContent(children, 'description')).toEqual(['Parent']);

    // An update keeps its place in the order.
    parent.update({ title: 'Parent 2', link: [{ rel: 'icon', href: '/parent-2.png' }] });
    expect(document.title).toBe('Child · App');
    expect(hrefs(children, 'icon')).toEqual(['/child.png']);
    expect(metaContent(children, 'description')).toEqual(['Loader']);

    child.dispose();
    expect(document.title).toBe('Parent 2 · App');
    expect(hrefs(children, 'icon')).toEqual(['/parent-2.png']);
  });

  it('does not bring back the previous page when an override is disposed after navigation', async () => {
    const { applyClientHead, addClientHead } = await loadHeadClient();
    const { children } = stubDocumentHead();
    applyClientHead(pageHead('~ada', 'Ada'));
    const entry = addClientHead({ link: [{ rel: 'icon', href: '/avatars/ada.png' }] });

    applyClientHead(pageHead('Settings', 'Settings'));
    expect(hrefs(children, 'icon')).toEqual(['/avatars/ada.png']);

    entry.dispose();
    expect(document.title).toBe('Settings · App');
    expect(metaContent(children, 'description')).toEqual(['Settings']);
    expect(hrefs(children, 'icon')).toEqual(['/favicon.ico', '/app.svg']);

    entry.dispose();
    expect(hrefs(children, 'icon')).toEqual(['/favicon.ico', '/app.svg']);
  });

  it('ends with one set of icon links whichever runs first, dispose or navigation', async () => {
    const steps = {
      disposeFirst: ['dispose', 'navigate', 'add'],
      navigateFirst: ['navigate', 'dispose', 'add'],
      addFirst: ['navigate', 'add', 'dispose'],
    } as const;
    for (const order of Object.values(steps)) {
      const { applyClientHead, addClientHead } = await loadHeadClient();
      const { children } = stubDocumentHead();
      applyClientHead(pageHead('~ada', 'Ada'));
      const outgoing = addClientHead({ link: [{ rel: 'icon', href: '/avatars/ada.png' }] });
      expect(hrefs(children, 'icon')).toEqual(['/avatars/ada.png']);

      for (const step of order) {
        if (step === 'dispose') {
          outgoing.dispose();
        } else if (step === 'navigate') {
          applyClientHead(pageHead('~bob', 'Bob'));
        } else {
          addClientHead({ link: [{ rel: 'icon', href: '/avatars/bob.png' }] });
        }
        const icons = hrefs(children, 'icon');
        expect(icons.length === 1 || icons.join() === '/favicon.ico,/app.svg').toBe(true);
      }

      expect(hrefs(children, 'icon')).toEqual(['/avatars/bob.png']);
      expect(metaContent(children, 'description')).toEqual(['Bob']);
      expect(document.title).toBe('~bob · App');
    }
  });

  it('keeps a managed link with camel-case attributes when an override changes the title', async () => {
    const { applyClientHead, addClientHead } = await loadHeadClient();
    const { children, documentStub } = stubDocumentHead();
    applyClientHead({
      title: 'Page',
      link: [{ rel: 'stylesheet', href: '/a.css', crossOrigin: 'anonymous' }],
    });
    const stylesheet = live(children).find((el) => el.getAttribute('rel') === 'stylesheet');
    documentStub.createElement.mockClear();

    const entry = addClientHead({ title: 'One' });
    entry.update({ title: 'Two' });
    entry.dispose();

    expect(stylesheet?.removed).toBe(false);
    expect(live(children)).toEqual([stylesheet]);
    expect(documentStub.createElement).not.toHaveBeenCalled();
  });

  it('waits for the initial page head before touching the document', async () => {
    const { initClientHead, addClientHead } = await loadHeadClient();
    const { children, documentStub } = stubDocumentHead();

    addClientHead({ title: 'Early', link: [{ rel: 'icon', href: '/early.png' }] });
    expect(document.title).toBe('Initial');
    expect(documentStub.createElement).not.toHaveBeenCalled();

    initClientHead({ title: 'Server' });
    expect(document.title).toBe('Early');
    expect(hrefs(children, 'icon')).toEqual(['/early.png']);
  });
});

describe('client head link overrides', () => {
  type HeadClient = typeof import('../../src/pages/head-client.ts');

  async function loadHeadClient(): Promise<HeadClient> {
    vi.resetModules();
    return import('../../src/pages/head-client.ts');
  }

  const links = (children: Array<HeadElement>) =>
    children.flatMap((el) =>
      !el.removed && el.tagName === 'LINK'
        ? [
            [el.getAttribute('rel'), el.getAttribute('hreflang'), el.getAttribute('href')]
              .filter(Boolean)
              .join(' '),
          ]
        : [],
    );

  const loader = {
    title: 'Page',
    link: [
      { rel: 'stylesheet', href: '/app.css' },
      { rel: 'icon', href: '/favicon.ico', sizes: '48x48' },
      { rel: 'shortcut icon', type: 'image/svg+xml', href: '/app.svg' },
      { rel: 'apple-touch-icon', href: '/touch.png' },
      { rel: 'canonical', href: 'https://example.com/page' },
      { rel: 'alternate', hreflang: 'en', href: '/en/page' },
      { rel: 'alternate', hreflang: 'de', href: '/de/page' },
    ],
  };
  const loaderLinks = [
    'stylesheet /app.css',
    'icon /favicon.ico',
    'shortcut icon /app.svg',
    'apple-touch-icon /touch.png',
    'canonical https://example.com/page',
    'alternate en /en/page',
    'alternate de /de/page',
  ];

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('replaces both icons with one, and keeps the apple-touch-icon', async () => {
    const { applyClientHead, addClientHead } = await loadHeadClient();
    const { children } = stubDocumentHead();
    applyClientHead(loader);

    const entry = addClientHead({ link: [{ rel: 'Icon', href: '/avatar.png' }] });

    expect(links(children)).toEqual([
      'stylesheet /app.css',
      'apple-touch-icon /touch.png',
      'canonical https://example.com/page',
      'alternate en /en/page',
      'alternate de /de/page',
      'Icon /avatar.png',
    ]);
    entry.dispose();
    expect(links(children)).toEqual(loaderLinks);
  });

  it('replaces canonical, and an alternate only for the same language and type', async () => {
    const { applyClientHead, addClientHead } = await loadHeadClient();
    const { children } = stubDocumentHead();
    applyClientHead(loader);

    const entry = addClientHead({
      link: [
        { rel: 'canonical', href: 'https://example.com/other' },
        { rel: 'alternate', hrefLang: 'de', href: '/de/other' },
        { rel: 'alternate', type: 'application/rss+xml', href: '/feed.xml' },
      ],
    });

    expect(links(children)).toEqual([
      'stylesheet /app.css',
      'icon /favicon.ico',
      'shortcut icon /app.svg',
      'apple-touch-icon /touch.png',
      'alternate en /en/page',
      'canonical https://example.com/other',
      'alternate de /de/other',
      'alternate /feed.xml',
    ]);
    entry.dispose();
    expect(links(children)).toEqual(loaderLinks);
  });

  it('reloads a relative link for the next page, not for an override on the current one', async () => {
    const { applyClientHead, addClientHead } = await loadHeadClient();
    const { children, documentStub } = stubDocumentHead();
    const link = [{ rel: 'stylesheet', href: './theme.css' }];
    documentStub.baseURI = 'https://app.test/a/one';
    applyClientHead({ link });
    const [loaded] = children;

    // Back moves the document URL while the old page is still on screen.
    documentStub.baseURI = 'https://app.test/b/one';
    addClientHead({ title: 'Saving' }).dispose();
    expect(loaded.removed).toBe(false);

    applyClientHead({ link });
    expect(loaded.removed).toBe(true);
    expect(links(children)).toEqual(['stylesheet ./theme.css']);
  });

  it('tracks the URL a link loads when an override moves it', async () => {
    const { applyClientHead, addClientHead } = await loadHeadClient();
    const { children, documentStub } = stubDocumentHead();
    const theme = { rel: 'stylesheet', href: './theme.css' };
    documentStub.baseURI = 'https://app.test/a/one';
    const app = { rel: 'stylesheet', href: '/app.css' };
    applyClientHead({ link: [app, theme] });
    const loaded = children[1];

    // The override puts `app` last, which moves `theme` first and loads it from the new directory.
    documentStub.baseURI = 'https://app.test/b/one';
    addClientHead({ link: [app] });
    expect(children[0]).toBe(loaded);

    applyClientHead({ link: [app, theme] });
    expect(loaded.removed).toBe(false);
  });

  it('keeps stylesheet variants for the same href', async () => {
    const { applyClientHead, addClientHead } = await loadHeadClient();
    const { children } = stubDocumentHead();
    const stylesheet = { rel: 'stylesheet', href: '/app.css' };
    applyClientHead({ link: [{ ...stylesheet, media: 'screen' }] });
    const entry = addClientHead({ link: [{ ...stylesheet, media: 'print' }] });
    expect(children.map((el) => el.getAttribute('media'))).toEqual(['screen', 'print']);
    entry.dispose();
    expect(children.map((el) => el.getAttribute('media'))).toEqual(['screen']);
  });

  it('adds other links alongside the page links, without duplicating an exact match', async () => {
    const { applyClientHead, addClientHead } = await loadHeadClient();
    const { children } = stubDocumentHead();
    applyClientHead(loader);

    const stylesheets = () => links(children).filter((link) => link.startsWith('stylesheet'));
    const entry = addClientHead({
      link: [
        { rel: 'stylesheet', href: '/profile.css' },
        { rel: 'preconnect', href: 'https://cdn.example.com' },
      ],
    });
    expect(stylesheets()).toEqual(['stylesheet /app.css', 'stylesheet /profile.css']);
    expect(links(children)).toEqual([
      ...loaderLinks,
      'stylesheet /profile.css',
      'preconnect https://cdn.example.com',
    ]);

    const again = addClientHead({ link: [{ rel: 'stylesheet', href: '/app.css' }] });
    expect(stylesheets()).toEqual(['stylesheet /profile.css', 'stylesheet /app.css']);

    again.dispose();
    entry.dispose();
    expect(links(children)).toEqual(loaderLinks);
  });
});
