import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

/**
 * A modal on the native <dialog> (showModal): the page behind is inert, Tab stays inside, Escape closes,
 * and focus returns to where it was when the dialog closes.
 */
export function Modal({ labelledBy, label, className = "modal", onClose, children }: { labelledBy?: string; label?: string; className?: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    const before = document.activeElement as HTMLElement | null;
    if (!d.open) d.showModal();
    d.querySelector<HTMLElement>("[autofocus], input, select, textarea, button.primary, button")?.focus();
    const onCancel = (e: Event) => {
      e.preventDefault();
      close.current();
    };
    d.addEventListener("cancel", onCancel);
    return () => {
      d.removeEventListener("cancel", onCancel);
      if (d.open) d.close();
      before?.focus?.();
    };
  }, []);
  return (
    <dialog ref={ref} className="modal-dialog" aria-labelledby={labelledBy} aria-label={label}>
      {className ? <div className={className}>{children}</div> : children}
    </dialog>
  );
}

type Ask = ({ kind: "text"; message: string; initial: string; resolve: (v: string | undefined) => void } | { kind: "confirm"; message: string; resolve: (v: boolean) => void }) & { id: number };

let current: Ask | undefined;
let seq = 0;
const listeners = new Set<() => void>();
const show = (a: Ask | undefined) => {
  current = a;
  for (const fn of listeners) fn();
};

/** Styled replacement for window.prompt (does not block the page). Resolves undefined when cancelled. */
export function askText(message: string, initial = ""): Promise<string | undefined> {
  current?.kind === "text" ? current.resolve(undefined) : current?.resolve(false);
  return new Promise((resolve) => show({ kind: "text", message, initial, resolve, id: ++seq }));
}

/** Styled replacement for window.confirm. */
export function askConfirm(message: string): Promise<boolean> {
  current?.kind === "text" ? current.resolve(undefined) : current?.resolve(false);
  return new Promise((resolve) => show({ kind: "confirm", message, resolve, id: ++seq }));
}

/** Renders the open askText / askConfirm (mounted once in App). */
export function DialogHost() {
  const ask = useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    () => current,
  );
  if (!ask) return null;
  return <AskDialog key={ask.id} ask={ask} />;
}

function AskDialog({ ask }: { ask: Ask }) {
  const [value, setValue] = useState(ask.kind === "text" ? ask.initial : "");
  const finish = (ok: boolean) => {
    show(undefined);
    if (ask.kind === "text") ask.resolve(ok ? value : undefined);
    else ask.resolve(ok);
  };
  return (
    <Modal label={ask.message} className="modal ask-dialog" onClose={() => finish(false)}>
      <form
        className="ask-form"
        onSubmit={(e) => {
          e.preventDefault();
          finish(true);
        }}
      >
        <p>{ask.message}</p>
        {ask.kind === "text" && <input autoFocus aria-label={ask.message} value={value} onChange={(e) => setValue(e.target.value)} />}
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="quiet" onClick={() => finish(false)}>
            キャンセル
          </button>
          <button type="submit" className="primary">
            OK
          </button>
        </div>
      </form>
    </Modal>
  );
}
