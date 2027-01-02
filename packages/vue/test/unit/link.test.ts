// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { createSsrRouter } from 'void/pages-client';
import { createApp, defineComponent, h, nextTick, onErrorCaptured, ref, toHandlerKey } from 'vue';
import type { App, Component } from 'vue';
import { Link } from '../../src/runtime/link.ts';

type LinkProps = InstanceType<typeof Link>['$props'];

const mountedApps: Array<App> = [];

afterEach(() => {
  for (const app of mountedApps.splice(0)) {
    app.unmount();
  }
});

function mount(component: Component, props?: Record<string, unknown>) {
  const visit = vi.fn(() => Promise.resolve({}));
  const app = createApp(component, props);
  app.provide('__void_router', {
    ...createSsrRouter('/'),
    visit,
    prefetch: () => Promise.resolve(),
  });
  app.config.errorHandler = () => {};
  const container = document.createElement('div');
  app.mount(container);
  mountedApps.push(app);
  return { element: container.firstElementChild as HTMLElement, visit };
}

/** Mounts a component that renders a Link. Vue adds the component's listeners to the Link's. */
function mountLink(props: LinkProps, listeners?: Record<string, unknown>) {
  return mount(() => h(Link, props, () => 'Users'), listeners);
}

function dispatch(element: HTMLElement, type: string): Event {
  const event = new MouseEvent(type, { cancelable: true });
  element.dispatchEvent(event);
  return event;
}

function wait(ms?: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

describe('Link listeners', () => {
  it.each([
    {},
    { method: 'POST' },
    { prefetch: 'hover' },
    { prefetch: 'click' },
    { prefetch: ['hover', 'click'] },
  ] as const)('run once per event with %o', (props) => {
    // Void adds its own listeners for some of these, depending on the props.
    const events = [
      'mouseenter',
      'mousedown',
      'focus',
      'click',
      'mouseleave',
      'touchstart',
      'keydown',
    ];
    const calls: Array<string> = [];
    const listeners = Object.fromEntries(
      events.map((type) => [toHandlerKey(type), () => calls.push(type)]),
    );
    const { element } = mountLink({ href: '/users', ...props }, listeners);
    for (const type of events) {
      dispatch(element, type);
    }
    expect(calls).toEqual(events);
  });

  // What each listener does, then the calls, errors and visits, then whether the click is cancelled.
  it.each([
    [['log', 'log'], 'call 1, call 2, visit', true],
    [['stop', 'prevent'], 'call 1, call 2', true],
    [['throw', 'prevent'], 'call 1, error 1, call 2', true],
    [['throw', 'throw', 'throw'], 'call 1, error 1, call 2, error 2, call 3, error 3', false],
    [['hide, throw', 'throw'], 'call 1, error 1, call 2, error 2', false],
    [['stop, throw', 'prevent'], 'call 1, error 1', false],
    [['reject', 'log'], 'call 1, call 2, visit, error 1', true],
  ])('run in order, before the visit: %j', async (listeners, expected, cancelled) => {
    const log: Array<string> = [];
    const shown = ref(true);
    const onClick = listeners.map((steps, i) => (event: Event): void | Promise<void> => {
      const error = new Error(String(i + 1));
      log.push(`call ${error.message}`);
      if (steps.includes('prevent')) {
        event.preventDefault();
      }
      if (steps.includes('stop')) {
        event.stopImmediatePropagation();
      }
      if (steps.includes('hide')) {
        shown.value = false;
      }
      if (steps.includes('throw')) {
        throw error;
      }
      if (steps.includes('reject')) {
        return Promise.reject(error);
      }
    });
    // A POST link is a button, so a click that Void leaves alone stays on the page.
    const Logout = () => h(Link, { href: '/logout', method: 'POST' });
    const Parent = defineComponent(() => {
      onErrorCaptured((error) => {
        log.push(`error ${error.message}`);
        return false;
      });
      return () => h(Logout, { onClick });
    });
    const { element, visit } = mount(() => (shown.value ? h(Parent) : null));
    visit.mockImplementation(() => {
      log.push('visit');
      return Promise.resolve({});
    });
    await nextTick();
    expect(dispatch(element, 'click').defaultPrevented).toBe(cancelled);
    await wait();
    expect(log.join(', ')).toBe(expected);
  });

  it('run again when the same event is dispatched again', async () => {
    const onClick = vi.fn().mockImplementationOnce(() => {
      throw new Error('Not ready');
    });
    const { element, visit } = mountLink({ href: '/logout', method: 'POST' }, { onClick });
    // Vue ignores events that are not newer than the listener.
    await wait(5);
    const event = dispatch(element, 'click');
    expect(visit).not.toHaveBeenCalled();
    element.dispatchEvent(event);
    expect(onClick).toHaveBeenCalledTimes(2);
    expect(visit).toHaveBeenCalledOnce();
  });
});

it('Link lets passed attributes replace its own', () => {
  const link = mountLink({ href: '/', class: 'nav', 'aria-current': 'step' }).element;
  expect(link.className).toBe('nav');
  expect(link.getAttribute('aria-current')).toBe('step');

  const button = mountLink({ href: '/users', method: 'POST' }).element;
  expect(button.getAttribute('type')).toBe('button');
  const submit = mountLink({ href: '/users', method: 'POST', type: 'submit' }).element;
  expect(submit.getAttribute('type')).toBe('submit');
});
