/** The screen's stylesheet, scoped under `.vpf` so the browser can add it to any page. */
export const PAGE_FALLBACK_STYLE: string = `
/* Scoped under .vpf so the screen can be dropped into any page in the browser. */
.vpf {
  --vpf-bg: #fafafa;
  --vpf-card: #fff;
  --vpf-fg: #18181b;
  --vpf-muted: #71717a;
  --vpf-line: #e4e4e7;
  --vpf-red: #dc2626;
  --vpf-red-soft: #fee2e2;
  --vpf-pill: #f4f4f5;
  --vpf-primary: #18181b;
  --vpf-primary-fg: #fafafa;
  --vpf-code: #f4f4f5;
  color-scheme: light dark;
  box-sizing: border-box;
  min-height: 100vh;
  margin: 0;
  padding: 24px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--vpf-bg);
  color: var(--vpf-fg);
  font:
    15px/1.55 system-ui,
    -apple-system,
    'Segoe UI',
    Roboto,
    'Helvetica Neue',
    Arial,
    sans-serif;
  text-align: left;
}

@media (prefers-color-scheme: dark) {
  .vpf {
    --vpf-bg: #09090b;
    --vpf-card: #18181b;
    --vpf-fg: #fafafa;
    --vpf-muted: #a1a1aa;
    --vpf-line: #27272a;
    --vpf-red: #f87171;
    --vpf-red-soft: rgba(248, 113, 113, 0.15);
    --vpf-pill: #27272a;
    --vpf-primary: #fafafa;
    --vpf-primary-fg: #18181b;
    --vpf-code: #27272a;
  }
}

.vpf * {
  box-sizing: border-box;
}

.vpf svg {
  flex: none;
}

.vpf-card {
  width: 100%;
  max-width: 560px;
  padding: 32px;
  border: 1px solid var(--vpf-line);
  border-radius: 16px;
  background: var(--vpf-card);
  box-shadow:
    0 1px 2px rgba(0, 0, 0, 0.04),
    0 8px 24px rgba(0, 0, 0, 0.04);
}

/* Warning icon beside the heading, description and actions. */
.vpf-head {
  display: flex;
  align-items: flex-start;
  gap: 16px;
}

.vpf-head > div {
  flex: 1;
  min-width: 0;
}

.vpf-alert {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  border-radius: 999px;
  background: var(--vpf-red-soft);
  color: var(--vpf-red);
}

.vpf-alert svg {
  width: 20px;
  height: 20px;
}

.vpf-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 10px;
  border-radius: 999px;
  background: var(--vpf-pill);
  color: var(--vpf-muted);
  font-size: 12px;
  font-weight: 600;
  line-height: 20px;
}

.vpf-pill svg {
  width: 13px;
  height: 13px;
}

.vpf-status {
  background: var(--vpf-red-soft);
  color: var(--vpf-red);
  font-variant-numeric: tabular-nums;
}

/* Heading, with the status and origin at the end of its line. */
.vpf-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 4px 12px;
  /* Centres the first line on the 40px icon. */
  margin: 5px 0 8px;
}

.vpf-marks {
  display: inline-flex;
  gap: 6px;
}

.vpf h1 {
  margin: 0;
  font-size: 22px;
  line-height: 1.3;
  font-weight: 650;
  letter-spacing: -0.01em;
}

.vpf-body {
  margin: 0 0 24px;
  color: var(--vpf-muted);
}

/* Try again and Go home. */
.vpf-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.vpf-button {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  border: 1px solid var(--vpf-line);
  border-radius: 10px;
  color: var(--vpf-fg);
  font-size: 14px;
  font-weight: 550;
  text-decoration: none;
  background: transparent;
}

.vpf-button:hover {
  background: var(--vpf-pill);
}

.vpf-primary {
  border-color: var(--vpf-primary);
  background: var(--vpf-primary);
  color: var(--vpf-primary-fg);
}

.vpf-primary:hover {
  background: var(--vpf-primary);
  opacity: 0.88;
}

/* Reference id, copy button and time. */
.vpf-reference {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  margin-top: 24px;
  padding-top: 16px;
  border-top: 1px solid var(--vpf-line);
  color: var(--vpf-muted);
  font-size: 13px;
}

.vpf-reference-id {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.vpf code,
.vpf pre {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

.vpf-reference code {
  padding: 1px 6px;
  border-radius: 6px;
  background: var(--vpf-code);
  color: var(--vpf-fg);
  font-size: 12px;
}

.vpf-copy {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.vpf-copy:hover {
  background: var(--vpf-pill);
  color: var(--vpf-fg);
}

.vpf-copy svg,
.vpf-time svg {
  width: 13px;
  height: 13px;
}

.vpf-time {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
  font-variant-numeric: tabular-nums;
}

/* Development panel. */
.vpf-dev {
  margin-top: 20px;
  border: 1px dashed var(--vpf-line);
  border-radius: 12px;
  padding: 14px 16px;
  font-size: 13px;
}

.vpf-dev-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  color: var(--vpf-muted);
}

.vpf-tag {
  padding: 1px 8px;
  border-radius: 999px;
  background: var(--vpf-pill);
  color: var(--vpf-muted);
  font-size: 11px;
  font-weight: 650;
  letter-spacing: 0.04em;
  text-transform: uppercase;
}

.vpf-where {
  color: var(--vpf-fg);
  font-weight: 550;
}

.vpf pre {
  margin: 10px 0 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 12px;
  line-height: 1.6;
}

.vpf-message {
  color: var(--vpf-red);
  font-weight: 600;
}

.vpf-stack {
  max-height: 280px;
  overflow: auto;
  color: var(--vpf-muted);
}

.vpf-hint {
  margin: 10px 0 0;
  color: var(--vpf-muted);
}
`;
