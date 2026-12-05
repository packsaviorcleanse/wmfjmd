import type { ReactNode } from "react";

export type FirstRunStep = {
  marker: string;
  title: string;
  detail: string;
};

export type FirstRunAction = {
  href: string;
  label: string;
  primary?: boolean;
};

export default function FirstRunGuide({
  testId,
  eyebrow,
  title,
  summary,
  steps,
  actions,
  note,
  retryLabel,
  retryBusy = false,
  onRetry,
}: {
  testId: string;
  eyebrow: string;
  title: string;
  summary: string;
  steps: FirstRunStep[];
  actions: FirstRunAction[];
  note?: ReactNode;
  retryLabel: string;
  retryBusy?: boolean;
  onRetry: () => void;
}) {
  const titleId = `${testId}-title`;
  return (
    <section className="al-first-run" data-testid={testId} aria-labelledby={titleId}>
      <header className="al-first-run__header">
        <span className="al-first-run__eyebrow">{eyebrow}</span>
        <h2 id={titleId}>{title}</h2>
        <p>{summary}</p>
      </header>
      <ol className="al-first-run__steps">
        {steps.map((step) => (
          <li key={step.marker}>
            <span>{step.marker}</span>
            <div>
              <strong>{step.title}</strong>
              <p>{step.detail}</p>
            </div>
          </li>
        ))}
      </ol>
      <footer className="al-first-run__footer">
        <div className="al-first-run__actions">
          {actions.map((action) => (
            <a key={action.href} href={action.href}
               className={action.primary ? "is-primary" : undefined}>
              {action.label}
            </a>
          ))}
          <button type="button" onClick={onRetry} disabled={retryBusy} data-testid="retry-runs">
            {retryLabel}
          </button>
        </div>
        {note && <p className="al-first-run__note">{note}</p>}
      </footer>
    </section>
  );
}
