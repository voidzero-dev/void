import { useEffect, useState } from 'react';
import type { Example } from '../../src/examples.ts';
import { getExample } from '../../src/examples.ts';
import { SourceLink } from '../../src/source-link.tsx';
import type { Props } from './[variant].server.ts';

function ImagePreview({ targetUrl, title }: { targetUrl: string; title: string }) {
  const [imageSrc, setImageSrc] = useState<string>();
  const [size, setSize] = useState('Loading image…');
  const [responseInfo, setResponseInfo] = useState('Fetching image…');

  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | undefined;

    async function load() {
      let info = '';
      try {
        const response = await fetch(targetUrl, { cache: 'no-store', signal: controller.signal });
        info = [
          `HTTP ${response.status}`,
          ...Array.from(response.headers, ([k, v]) => `${k}: ${v}`),
        ].join('\n');
        setResponseInfo(info);
        const bytes = await response.arrayBuffer();
        if (controller.signal.aborted) {
          return;
        }
        info += `\n\nBody: ${bytes.byteLength.toLocaleString()} bytes`;
        const png = new DataView(bytes);
        if (
          !response.ok ||
          bytes.byteLength < 24 ||
          png.getUint32(0) !== 0x89_50_4e_47 ||
          png.getUint32(4) !== 0x0d_0a_1a_0a
        ) {
          info += `\n\n${new TextDecoder().decode(bytes.slice(0, 2000))}`;
          throw new Error(
            response.ok ? 'The response body is not a PNG.' : `HTTP ${response.status}`,
          );
        }
        info += `\nPNG: ${png.getUint32(16)} × ${png.getUint32(20)}`;
        objectUrl = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
        setImageSrc(objectUrl);
        setResponseInfo(info);
      } catch (error) {
        if (controller.signal.aborted) {
          return;
        }
        setSize('Image failed to load. See the response below and server log.');
        setResponseInfo(`${info}\n\nImage request/body failed: ${String(error)}`.trim());
      }
    }

    void load();
    return () => {
      controller.abort();
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [targetUrl]);

  return (
    <section aria-label="Image preview">
      <div className="preview">
        {imageSrc && (
          <img
            src={imageSrc}
            alt={title}
            onLoad={(event) =>
              setSize(
                `${event.currentTarget.naturalWidth} × ${event.currentTarget.naturalHeight} PNG`,
              )
            }
            onError={() =>
              setSize('Image could not be decoded. See the response below and server log.')
            }
          />
        )}
      </div>
      <p role="status">{size}</p>
      <p>
        <a href={imageSrc ?? targetUrl}>Open PNG</a> |{' '}
        <a href={imageSrc ?? targetUrl} download={`${title}.png`}>
          Download PNG
        </a>
      </p>
      <p>
        <code>{targetUrl}</code>
      </p>
      <h2>Response</h2>
      <pre role="status">{responseInfo}</pre>
    </section>
  );
}

function TextPreview({ targetUrl, example }: { targetUrl: string; example: Example }) {
  const [body, setBody] = useState('Loading response…');
  const [responseInfo, setResponseInfo] = useState('Fetching route…');
  const [postResult, setPostResult] = useState<string>();

  useEffect(() => {
    const controller = new AbortController();

    async function load() {
      let info = '';
      try {
        const response = await fetch(targetUrl, { cache: 'no-store', signal: controller.signal });
        info = [
          `HTTP ${response.status}`,
          ...Array.from(response.headers, ([k, v]) => `${k}: ${v}`),
        ].join('\n');
        const text = await response.text();
        if (controller.signal.aborted) {
          return;
        }
        info += `\n\nBody: ${new TextEncoder().encode(text).byteLength.toLocaleString()} bytes`;
        setBody(text);
        setResponseInfo(info);
      } catch (error) {
        if (controller.signal.aborted) {
          return;
        }
        setBody(`Request failed: ${String(error)}`);
        setResponseInfo(info || `Request failed: ${String(error)}`);
      }
    }

    void load();
    return () => {
      controller.abort();
    };
  }, [targetUrl]);

  async function sendLivePost() {
    setPostResult('Sending POST…');
    try {
      const response = await fetch(targetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ note: 'Live POST alongside prerendered GET' }),
      });
      const text = await response.text();
      setPostResult(`HTTP ${response.status}\n${text}`);
    } catch (error) {
      setPostResult(`POST failed: ${String(error)}`);
    }
  }

  return (
    <section aria-label="Route preview">
      <div className="preview">
        <pre>{body}</pre>
      </div>
      <p>
        <a href={targetUrl}>Open raw response</a>
        {example.supportsLivePost && (
          <>
            {' '}
            |{' '}
            <button type="button" onClick={() => void sendLivePost()}>
              Send live POST
            </button>
          </>
        )}
      </p>
      <p>
        <code>{targetUrl}</code>
      </p>
      {postResult && (
        <>
          <h2>Live POST response</h2>
          <pre role="status">{postResult}</pre>
        </>
      )}
      <h2>GET response headers</h2>
      <pre role="status">{responseInfo}</pre>
    </section>
  );
}

export default function ExamplePage({ variant, values, targetUrl }: Props) {
  const example = getExample(variant);
  if (!example) {
    throw new Error(`Unknown example: ${variant}`);
  }
  return (
    <>
      <h1>{example.title}</h1>
      <p>{example.description}</p>
      <p>
        <SourceLink file={example.file} />
      </p>
      {variant === 'og' && (
        <p>
          <SourceLink file="src/card.tsx" /> | <SourceLink file="src/posts.ts" /> |{' '}
          <a href="/og/missing">Missing article (404)</a>
        </p>
      )}
      <pre>{example.code}</pre>
      {example.controls.length > 0 && (
        <form key={`${variant}:${targetUrl}`} method="get" className="controls">
          {example.controls.map((control) => (
            <label key={control.name}>
              {control.label}
              {control.options ? (
                <select
                  name={control.name}
                  defaultValue={values[control.name]}
                  onChange={(event) => event.currentTarget.form?.requestSubmit()}
                >
                  {control.options.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  name={control.name}
                  defaultValue={values[control.name]}
                  onBlur={(event) => {
                    if (event.currentTarget.value !== values[control.name]) {
                      event.currentTarget.form?.requestSubmit();
                    }
                  }}
                />
              )}
            </label>
          ))}
          <button type="submit">Update</button>
        </form>
      )}
      <div className="demo">
        {example.kind === 'image' ? (
          <ImagePreview targetUrl={targetUrl} title={example.title} />
        ) : (
          <TextPreview targetUrl={targetUrl} example={example} />
        )}
        <aside>
          <h2>Expected</h2>
          <ul>
            {example.checks.map((check) => (
              <li key={check}>{check}</li>
            ))}
          </ul>
        </aside>
      </div>
    </>
  );
}
