import { behaviorChanges } from "@ddd/review";
import { unifiedDiff, validateModelText } from "@ddd/core";
import { type Proposal, type ProposalScope } from "@ddd/board";
import { useEffect, useMemo, useState } from "react";
import { api, describeError } from "../api.ts";
import { PROPOSE_KINDS, type ProposeKind } from "../lib/propose.ts";
import { DiffView } from "./DiffView.tsx";
import { Modal } from "./Modal.tsx";


/** Asks for a proposal (local rules, or Claude when AI is on) and shows it as a diff; nothing changes until applied. */
export function ProposeDialog({
  projectId,
  text,
  context,
  aggregate,
  initialKind,
  aiActive,
  onApply,
  onClose,
}: {
  projectId: string;
  text: string;
  context: string;
  aggregate: string;
  initialKind: ProposeKind;
  aiActive: boolean;
  onApply: (yaml: string) => void;
  onClose: () => void;
}) {
  const [kind, setKind] = useState<ProposeKind>(initialKind);
  const [instruction, setInstruction] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [proposal, setProposal] = useState<Proposal>();
  const [scope, setScope] = useState<ProposalScope>();
  const [errors, setErrors] = useState<string[]>([]);

  const run = async (k: ProposeKind, instr?: string) => {
    setBusy(true);
    setError(undefined);
    setProposal(undefined);
    try {
      const r = await api.propose(projectId, { yaml: text, context, aggregate, kind: k, instruction: instr || undefined });
      if (!r.proposal) setError(r.message ?? "提案を作れませんでした。");
      else {
        setProposal(r.proposal);
        setScope(r.scope);
      }
      setErrors((r.diagnostics ?? []).filter((d) => d.severity === "error").map((d) => d.message));
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (initialKind !== "custom") void run(initialKind);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const diff = useMemo(() => (proposal && proposal.yaml !== text ? unifiedDiff("model.ddd.yaml", text, proposal.yaml) : ""), [proposal, text]);
  // What the proposal changes in behaviour (docs/reference/discovery-and-editing.md §13): checks it loosens come first.
  const changes = useMemo(() => {
    if (!proposal || proposal.yaml === text) return [];
    const before = validateModelText(text);
    const after = validateModelText(proposal.yaml);
    return before.ok && after.ok && before.analysis && after.analysis ? behaviorChanges(before.analysis, after.analysis) : [];
  }, [proposal, text]);
  const weakening = changes.filter((c) => c.weakens);

  return (
    <Modal labelledBy="propose-title" className="modal reflect" onClose={onClose}>
      <h2 id="propose-title">
        {aggregate} への提案 <span className={`small ${aiActive ? "ai-on" : "muted"}`}>{aiActive ? "AI（Claude）" : "ローカルのルールで提案"}</span>
      </h2>
      <div className="row" role="tablist" style={{ flexWrap: "wrap" }}>
        {PROPOSE_KINDS.map((k) => (
          <button
            key={k.kind}
            role="tab"
            aria-selected={kind === k.kind}
            className={kind === k.kind ? "primary" : "quiet"}
            title={k.help}
            disabled={busy}
            onClick={() => {
              setKind(k.kind);
              void run(k.kind, instruction);
            }}
          >
            {k.label}
          </button>
        ))}
      </div>
      {aiActive ? (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            setKind("custom");
            void run("custom", instruction);
          }}
        >
          <input
            style={{ flex: 1 }}
            value={instruction}
            placeholder="AI への指示（例: 招待の再送を追加して。再送は3回まで）"
            aria-label="AI への指示"
            onChange={(e) => setInstruction(e.target.value)}
          />
          <button type="submit" disabled={busy || !instruction.trim()}>
            指示して提案
          </button>
        </form>
      ) : (
        <p className="small muted">自由な指示で提案させるには、ワークスペースの「設定」で AI の提案を有効にしてください。</p>
      )}

      {busy && <p className="small muted">{aiActive ? "Claude が考えています…" : "提案を作っています…"}</p>}
      {error && <p className="error-banner">{error}</p>}

      {proposal && (
        <>
          {scope && (scope.outside.length > 0 || scope.sensitive.length > 0) && (
            <section className="error-banner small" role="alert">
              {scope.outside.length > 0 && (
                <>
                  <div>▲ {aggregate} の外も変わります。意図した変更か確かめてください:</div>
                  <ul>
                    {scope.outside.map((p) => (
                      <li key={p}>
                        <code>{p}</code>
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {scope.sensitive.length > 0 && (
                <>
                  <div>▲ アクセスを決める設定（security・authorize・tenancy・rate_limit）が変わります:</div>
                  <ul>
                    {scope.sensitive.map((p) => (
                      <li key={p}>
                        <code>{p}</code>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </section>
          )}
          {proposal.summary.length > 0 && (
            <section>
              <h3>追加・変更される内容</h3>
              <ul className="small">
                {proposal.summary.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ul>
            </section>
          )}
          <div className="propose-notes">
            <NoteList title="モデルからわかっていること" items={proposal.facts} />
            <NoteList title="推測（チームで確認）" items={proposal.assumptions} tone="warn" />
            <NoteList title="ドメインエキスパートへの質問" items={proposal.questions} tone="ask" />
          </div>
          {changes.length > 0 && (
            <section className="behavior-changes">
              <h3>振る舞いの変化</h3>
              {weakening.length > 0 && (
                <p className="small sev-warning">▲ 検査を緩める変更が {weakening.length} 件あります。断っていた入力を受け付けるようになります。意図した変更か確かめてください。</p>
              )}
              <ul className="small">
                {changes.map((c, i) => (
                  <li key={i} className={c.weakens ? "behavior-weakens" : undefined}>
                    {c.weakens ? "▲ " : ""}
                    {c.text}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {errors.length > 0 && (
            <div className="error-banner small">
              <div>適用すると検証エラーが残ります。YAML で直してから保存してください。</div>
              {errors.slice(0, 5).map((m, i) => (
                <div key={i}>✕ {m}</div>
              ))}
            </div>
          )}
          {diff ? (
            <div className="panel" style={{ maxHeight: 320, overflow: "auto" }}>
              <DiffView diff={diff} />
            </div>
          ) : (
            <p className="small muted">追加するものはありません。</p>
          )}
        </>
      )}

      <div className="row modal-actions">
        <button className="primary" disabled={!proposal || !diff} onClick={() => proposal && onApply(proposal.yaml)}>
          モデルに適用（未保存の変更として）
        </button>
        <button className="quiet" onClick={onClose}>
          閉じる
        </button>
      </div>
    </Modal>
  );
}

function NoteList({ title, items, tone }: { title: string; items: string[]; tone?: "warn" | "ask" }) {
  if (!items.length) return null;
  return (
    <section className={`propose-note${tone ? ` propose-note-${tone}` : ""}`}>
      <h4>{title}</h4>
      <ul className="small">
        {items.map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ul>
    </section>
  );
}
