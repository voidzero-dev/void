import type { Props } from './index.server.ts';

const endpoints = [
  ['GET', '/api/health', 'API route'],
  ['GET', '/api/echo/alice?q=1', 'API route with validated input'],
  ['POST', '/api/counter/visits', 'Durable Object'],
  ['PUT', '/api/kv/greeting', 'KV'],
  ['PUT', '/api/files/notes.txt', 'R2'],
  ['GET', '/hello.txt', 'Static file'],
] as const;

export default function HomePage({ title, answer }: Props) {
  return (
    <main>
      <link rel="stylesheet" href="/app.css" />
      <h1 id="ssr-title">{title}</h1>
      <p id="ssr-answer">loader-answer:{answer}</p>
      <ul>
        {endpoints.map(([method, path, feature]) => (
          <li key={path}>
            <code>
              {method} {path}
            </code>{' '}
            {feature}
          </li>
        ))}
      </ul>
    </main>
  );
}
