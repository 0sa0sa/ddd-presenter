import { applyEdits, ruleUsage, symbolParts, unifiedDiff, validateModelText, type Diagnostic, type EditOp, type ModelIR, type Path, type SymbolKind } from "@ddd/core";
import { diffBoard, emptyBoard, modelElements } from "@ddd/board";
import { lazy, Suspense, useCallback, useDeferredValue, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { api, ApiError, describeError, type Me, type Role } from "../api.ts";
import { href, navigate } from "../App.tsx";
import { DiffView } from "../components/DiffView.tsx";
import { Inspector } from "../components/Inspector.tsx";
import { Outline } from "../components/Outline.tsx";
import type { ProposeKind } from "../lib/propose.ts";
import { RulesView } from "../components/RulesView.tsx";
import { ScenariosView } from "../components/ScenariosView.tsx";
import { TopBar } from "../components/TopBar.tsx";
import type { GotoRequest } from "../components/YamlEditor.tsx";
import { buildOutline, flatten } from "../lib/outline.ts";
import { BoardTabs } from "../components/board/BoardTabs.tsx";
import { projectSession } from "../lib/projectSession.ts";
import type { SaveOutcome } from "../lib/sync.ts";
import { useSync } from "../lib/useSync.ts";
import { TutorialCoach } from "../components/TutorialCoach.tsx";
import { tutorialStore } from "../lib/tutorial.ts";
import { Modal } from "../components/Modal.tsx";
import type { DiagramLevel } from "../components/ArchitectureView.tsx";

/** Renamed elements the discovery board shows as notes; their notes follow the new name. */
const BOARD_KINDS = new Set<SymbolKind>(["aggregate", "entity", "valueObject", "enum", "error", "event"]);

// Each tab's heavy view (CodeMirror, React Flow, the generators' preview) loads when the tab is first opened.
const ArchitectureView = lazy(() => import("../components/ArchitectureView.tsx").then((m) => ({ default: m.ArchitectureView })));
const BoardView = lazy(() => import("../components/board/BoardView.tsx").then((m) => ({ default: m.BoardView })));
const HistoryView = lazy(() => import("../components/HistoryView.tsx").then((m) => ({ default: m.HistoryView })));
const PreviewView = lazy(() => import("../components/PreviewView.tsx").then((m) => ({ default: m.PreviewView })));
const ProposeDialog = lazy(() => import("../components/ProposeDialog.tsx").then((m) => ({ default: m.ProposeDialog })));
const ReviewView = lazy(() => import("../components/ReviewView.tsx").then((m) => ({ default: m.ReviewView })));
const SplitFormatDialog = lazy(() => import("../components/SplitFormatDialog.tsx").then((m) => ({ default: m.SplitFormatDialog })));
const YamlEditor = lazy(() => import("../components/YamlEditor.tsx").then((m) => ({ default: m.YamlEditor })));
const loadingView = <div className="view muted">読み込み中…</div>;

/** The project's tabs and how each lays out the workbench. */
const TABS = [
  { id: "discovery", label: "ディスカバリー", layout: "board", fill: true },
  { id: "model", label: "モデル (YAML)", layout: "inspector", fill: true },
  { id: "architecture", label: "アーキテクチャ", layout: "board", fill: true, usesAnalysis: true },
  { id: "rules", label: "ルール", layout: "inspector", usesAnalysis: true },
  { id: "scenarios", label: "シナリオ", layout: "inspector", usesAnalysis: true },
  { id: "review", label: "レビュー", layout: "full" },
  { id: "preview", label: "生成プレビュー", layout: "full", fill: true },
  { id: "history", label: "履歴", layout: "full" },
] as const satisfies readonly { id: string; label: string; layout: "board" | "inspector" | "full"; fill?: boolean; usesAnalysis?: boolean }[];
type TabSpec = (typeof TABS)[number];
type Tab = TabSpec["id"];

export function ProjectPage({ me, id, tab: tabParam, onLogout }: { me: Me; id: string; tab?: string; onLogout: () => void }) {
  const session = useMemo(() => projectSession(id), [id]);
  const modelSync = useSync(session.model);
  const [defaultTab, setDefaultTab] = useState<Tab>("model");
  // The former 図 tab is the architecture tab's domain level.
  const spec: TabSpec = TABS.find((t) => t.id === (tabParam === "diagram" ? "architecture" : tabParam)) ?? TABS.find((t) => t.id === defaultTab)!;
  const tab: Tab = spec.id;
  const [archLevel, setArchLevel] = useState<DiagramLevel>(() => (tabParam === "diagram" ? "domain" : rememberedLevel(id)));
  const chooseArchLevel = useCallback(
    (level: DiagramLevel) => {
      setArchLevel(level);
      rememberLevel(id, level);
    },
    [id],
  );
  // The domain level selects outline elements, so it has the inspector.
  const layout = tab === "architecture" && archLevel === "domain" ? "inspector" : spec.layout;
  const [project, setProject] = useState<{ name: string; workspace_id: string }>();
  const [role, setRole] = useState<Role>("viewer");
  const base = modelSync.base;
  const saved = useMemo(() => base && { version: base.version, yaml: base.value }, [base]);
  const text = modelSync.local ?? "";
  const [selectedId, setSelectedId] = useState<string>();
  const [goto, setGoto] = useState<GotoRequest>();
  const [message, setMessage] = useState("");
  const [status, setStatus] = useState<string>();
  const [loadError, setLoadError] = useState<string>();
  const conflict = modelSync.conflict;
  /** A generated file to show when the preview opens (from the architecture tab's links). */
  const [previewFocus, setPreviewFocus] = useState<string>();
  // The file link applies to one visit of the preview only.
  useEffect(() => {
    if (tabParam !== "preview") setPreviewFocus(undefined);
  }, [tabParam]);
  const lastGoodModel = useRef<ModelIR>(undefined);
  const [coach, setCoach] = useState(() => tutorialStore.get().projectId === id);
  const [ai, setAi] = useState<{ available: boolean; enabled: boolean; active: boolean; model: string | null }>();
  const [aiBusy, setAiBusy] = useState(false);
  const [propose, setPropose] = useState<{ context: string; aggregate: string; kind: ProposeKind }>();
  const [splitOpen, setSplitOpen] = useState(false);
  const [board, setBoard] = useState<{ id: string; name: string }>(() => {
    try {
      return { id: localStorage.getItem(`ddd.board.${id}`) ?? "main", name: "" };
    } catch {
      return { id: "main", name: "" };
    }
  });
  const boardSync = session.board(board.id);
  const [boardsVersion, setBoardsVersion] = useState(0);
  /** Unsaved edits left from an earlier visit (offered for restore); kept by the session, re-read on each render. */
  const draftOffer = modelSync.base ? session.draftOffer : undefined;
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const selectBoard = useCallback(
    (bid: string, name: string) => {
      setBoard((prev) => (prev.id === bid && prev.name === name ? prev : { id: bid, name }));
      try {
        localStorage.setItem(`ddd.board.${id}`, bid);
      } catch {
        // Private mode: the choice is not remembered.
      }
    },
    [id],
  );
  const noteRename = useCallback(
    (from: string, to: string, context?: string) => {
      // The editor's rename does not say where the type lives: a name declared in one context only is scoped to it.
      const declaredIn = new Set(lastGoodModel.current ? modelElements(lastGoodModel.current).filter((e) => e.kind !== "command" && e.name === from).map((e) => e.context) : []);
      session.pendingRenames.push({ from, to, context: context ?? (declaredIn.size === 1 ? [...declaredIn][0] : undefined) });
    },
    [session],
  );
  const aiActive = useRef(false);
  aiActive.current = !!ai?.active && role !== "viewer";

  const canEdit = role !== "viewer";
  const dirty = modelSync.dirty;
  const setText = useCallback((yaml: string) => session.model.edit(yaml), [session]);
  /** A panel replaced the model text and says what it did. */
  const applyYaml = useCallback(
    (yaml: string, msg: string) => {
      session.model.edit(yaml);
      setStatus(msg);
    },
    [session],
  );

  // Leaving the project (another route) writes the pending draft now.
  useEffect(() => () => session.flushDraft(), [session]);

  useEffect(() => {
    let live = true;
    api.assistStatus(id).then(
      (r) => live && setAi(r),
      () => live && setAi(undefined),
    );
    api.project(id).then(
      (p) => {
        if (!live) return;
        setProject(p.project);
        setRole(p.role);
      },
      (e) => live && setLoadError(e instanceof ApiError && e.status === 404 ? "このプロジェクトは存在しないか、閲覧権限がありません。" : describeError(e)),
    );
    return () => {
      live = false;
    };
  }, [id]);

  // A project whose model has no aggregates yet starts on the discovery board.
  const firstYaml = modelSync.remote.rev === 1 ? modelSync.base?.value : undefined;
  useEffect(() => {
    if (firstYaml === undefined) return;
    const parsed = validateModelText(firstYaml).model;
    if (parsed && parsed.contexts.every((c) => c.aggregates.length === 0 && c.useCases.length === 0)) setDefaultTab("discovery");
  }, [firstYaml]);

  // Validation runs in the browser with the same core library as the CLI and server.
  const deferred = useDeferredValue(text);
  const result = useMemo(() => validateModelText(deferred), [deferred]);
  const locate = result.locate;
  if (result.model) lastGoodModel.current = result.model;
  const model = result.model ?? lastGoodModel.current;
  const diagnostics: Diagnostic[] = result.diagnostics;
  const outline = useMemo(() => (model ? buildOutline(model, diagnostics) : []), [model, diagnostics]);
  const flat = useMemo(() => flatten(outline), [outline]);
  const rules = useMemo(() => (result.analysis ? ruleUsage(result.analysis) : []), [result.analysis]);
  const selected = flat.find((n) => n.id === selectedId);
  const savedCheck = useMemo(() => (saved ? validateModelText(saved.yaml) : undefined), [saved]);
  const errors = diagnostics.filter((d) => d.severity === "error").length;
  const warnings = diagnostics.filter((d) => d.severity === "warning").length;

  const setTab = (t: Tab) => navigate({ page: "project", id, tab: t });

  const gotoPath = useCallback(
    (path: Path) => {
      const loc = locate(path);
      if (!loc) return;
      if (tab !== "model") navigate({ page: "project", id, tab: "model" });
      setGoto({ line: loc.line, nonce: Date.now() });
    },
    [locate, tab, id],
  );

  const nodeLines = useMemo(() => flat.map((n) => ({ n, line: locate(n.path)?.line ?? 0 })).sort((a, b) => a.line - b.line), [flat, locate]);
  const onCursorLine = useCallback(
    (line: number) => {
      let best: (typeof nodeLines)[number] | undefined;
      for (const x of nodeLines) if (x.line <= line) best = x;
      if (best && best.n.id !== selectedId) setSelectedId(best.n.id);
    },
    [nodeLines, selectedId],
  );

  const onEdit = useCallback(
    (ops: EditOp[]): string | undefined => {
      if (!ops.length) return undefined;
      // A rename is refused when it adds errors (applyEdits checks before and after).
      const r = applyEdits(text, ops);
      if (!r.ok) return r.error;
      for (const op of ops) {
        if (op.op !== "rename") continue;
        const s = symbolParts(op.symbol);
        if (BOARD_KINDS.has(s.kind)) noteRename(s.name, op.to, s.context);
      }
      setText(r.text);
      return undefined;
    },
    [text, noteRename],
  );

  const report = useCallback(
    (r: SaveOutcome<{ ok: boolean }>) => {
      const st = session.model.get();
      if (!r.saved) {
        if (st.conflict) setStatus("ほかの人が先に保存しました");
        else if (st.error) setStatus(`保存できませんでした: ${st.error.message}`);
        return;
      }
      setMessage("");
      setStatus(r.response?.ok === false ? `v${r.version} として保存しました（エラーが残っているため生成はできません）` : `v${r.version} として保存しました`);
      const renames = session.pendingRenames.splice(0);
      if (renames.length)
        session.renameOnBoards(renames).then(
          (n) => n && setStatus(`v${r.version} として保存し、ボードの付箋 ${n} 枚の名前も更新しました`),
          (e) => setStatus(`v${r.version} として保存しました。ボードの付箋の名前は更新できませんでした: ${describeError(e)}`),
        );
    },
    [session],
  );

  const save = useCallback(async () => {
    const st = session.model.get();
    if (!canEdit || !st.dirty || st.conflict) return;
    setStatus("保存しています…");
    report(await session.model.save(message));
  }, [session, canEdit, message, report]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "s") {
        e.preventDefault();
        void save();
      }
    };
    const onUnload = (e: BeforeUnloadEvent) => {
      if (dirty) e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("beforeunload", onUnload);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("beforeunload", onUnload);
    };
  }, [save, dirty]);

  if (loadError) {
    return (
      <>
        <TopBar me={me} onLogout={onLogout} />
        <main className="page">
          <p className="error-banner">{loadError}</p>
          <a href="#/">ワークスペース一覧へ</a>
        </main>
      </>
    );
  }
  if (modelSync.loadError && !saved) {
    return (
      <>
        <TopBar me={me} onLogout={onLogout} />
        <main className="page">
          <p className="error-banner">{modelSync.loadError}</p>
          <a href="#/">ワークスペース一覧へ</a>
        </main>
      </>
    );
  }
  if (!saved || !project) return <div className="page muted">読み込み中…</div>;

  return (
    <>
      <TopBar
        me={me}
        onLogout={onLogout}
        crumbs={
          <>
            <a href={href({ page: "workspace", ws: project.workspace_id })}>ワークスペース</a>
            <span aria-hidden>/</span>
            <strong style={{ color: "var(--ink)" }}>{project.name}</strong>
            <span className="muted small">v{saved.version}</span>
            {!canEdit && <span className="role">閲覧のみ</span>}
          </>
        }
      >
        {!coach && (
          <button
            className="quiet small-button"
            onClick={() => {
              tutorialStore.show(id);
              setCoach(true);
            }}
            title="手順ガイドを表示します"
          >
            ガイド
          </button>
        )}
        <a className="small" data-tour="export-link" href={`/api/projects/${id}/export`} download>
          YAMLをエクスポート
        </a>
      </TopBar>
      <div className={`workbench${layout === "full" ? " no-inspector" : ""}${layout === "board" ? " is-board" : ""}`}>
        <Outline nodes={outline} selected={selectedId} onSelect={(n) => {
          setSelectedId(n.id);
          if (tab === "model") gotoPath(n.path);
        }} />
        <section className={`main${draftOffer && canEdit ? " has-notice" : ""}`}>
          <div
            className="tabs"
            role="tablist"
            aria-label="表示"
            onKeyDown={(e) => {
              const i = TABS.findIndex((t) => t.id === tab);
              const to = e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? TABS.length - 1 : undefined;
              if (to === undefined) return;
              e.preventDefault();
              const next = TABS[(to + TABS.length) % TABS.length]!;
              setTab(next.id);
              document.getElementById(`tab-${next.id}`)?.focus();
            }}
          >
            {TABS.map((t) => (
              <button
                key={t.id}
                id={`tab-${t.id}`}
                className="tab"
                role="tab"
                data-tour={`tab-${t.id}`}
                aria-selected={tab === t.id}
                aria-controls={`tabpanel-${t.id}`}
                tabIndex={tab === t.id ? 0 : -1}
                onClick={() => setTab(t.id)}
              >
                {t.label}
                {t.id === "model" && errors > 0 && <span className="sev-error small"> ✕{errors}</span>}
              </button>
            ))}
          </div>
          {draftOffer && canEdit && (
            <div className="merge-note" role="status" data-tour="draft-offer">
              <strong>前回の未保存の変更があります</strong>
              <span className="small">
                v{draftOffer.baseVersion} を元に {new Date(draftOffer.savedAt).toLocaleString()} まで編集した内容です。
                {draftOffer.baseVersion !== saved.version && ` その後 v${saved.version} が保存されています。復元して保存すると、差分を確認してからどちらを残すか選べます。`}
              </span>
              <div className="row" style={{ gap: 6 }}>
                <button
                  className="small-button primary"
                  onClick={() => {
                    session.resolveDraftOffer(true);
                    rerender();
                    setStatus("未保存の変更を復元しました。確認して保存してください");
                  }}
                >
                  復元する
                </button>
                <button
                  className="quiet small-button"
                  onClick={() => {
                    session.resolveDraftOffer(false);
                    rerender();
                  }}
                >
                  破棄する
                </button>
              </div>
            </div>
          )}
          <div className={`tab-body${"fill" in spec ? " fill" : ""}`} role="tabpanel" id={`tabpanel-${tab}`} aria-labelledby={`tab-${tab}`}>
            <Suspense fallback={loadingView}>
              {tab === "discovery" && (
                <div className="board-page">
                <BoardTabs
                  projectId={id}
                  current={board.id}
                  canEdit={canEdit}
                  refreshKey={boardsVersion}
                  onSelect={selectBoard}
                />
                <BoardView
                  key={board.id}
                  sync={boardSync}
                  boardId={board.id}
                  boardName={board.name}
                  user={me.user.username}
                  model={result.model}
                  projectId={id}
                  canEdit={canEdit}
                  modelText={text}
                  aiActive={!!ai?.active}
                  onImportNewBoard={async (name, imported) => {
                    const created = await api.createBoard(id, name);
                    await api.boardOps(id, diffBoard(emptyBoard(), imported, me.user.username), created.id);
                    selectBoard(created.id, created.name);
                    setBoardsVersion((v) => v + 1);
                    setStatus(`draw.io の図を新しいボード「${created.name}」に読み込みました`);
                  }}
                  onModelYaml={applyYaml}
                  onReflect={(yaml) => {
                    applyYaml(yaml, "ボードの内容をモデルに反映しました。差分を確認して保存してください");
                    navigate({ page: "project", id, tab: "model" });
                  }}
                />
                </div>
              )}
              {tab === "model" && (
                <div className="editor-wrap" data-tour="editor">
                  <YamlEditor
                    value={text}
                    onChange={setText}
                    diagnostics={diagnostics}
                    readOnly={!canEdit}
                    goto={goto}
                    onCursorLine={onCursorLine}
                    onMessage={setStatus}
                    onRenamed={noteRename}
                    ghost={
                      canEdit
                        ? {
                            llmEnabled: () => aiActive.current,
                            fetchLlm: async (t, o, signal) => {
                              const r = await api.assistInline(id, t, o, signal);
                              return r.suggestion ?? undefined;
                            },
                            onBusy: setAiBusy,
                          }
                        : undefined
                    }
                  />
                  <p className="editor-help small muted" data-tour="editor-help">
                    グレーの予測は Tab で確定・Esc で消す・⌥\ で今すぐ予測・Ctrl+Space 補完・F12 定義へ・F2 名前を一括変更
                    <span className="spacer" />
                    <button className="quiet small-button" onClick={() => setSplitOpen(true)} title="モデルを .proto / .domain / .flow に分けた形式で書き出す・読み込む">
                      複数ファイル形式…
                    </button>
                    <span className={ai?.active ? "ai-on" : "muted"}>
                      {ai?.active ? `AI: オン（${ai.model}）${aiBusy ? " 考えています…" : ""}` : ai?.available ? "AI: オフ（ワークスペースの設定で有効化）" : "予測: ローカルのみ"}
                    </span>
                  </p>
                  {diagnostics.length > 0 && (
                    <div className="diagnostics" aria-label="診断" data-tour="diagnostics">
                      {diagnostics.map((d, i) => (
                        <button key={i} onClick={() => d.line && setGoto({ line: d.line, nonce: Date.now() })}>
                          <span className={`sev sev-${d.severity}`}>
                            {d.severity === "error" ? "✕ エラー" : d.severity === "warning" ? "▲ 警告" : "ⓘ 情報"}
                            <span className="muted">{d.line ? ` ${d.line}行` : ""}</span>
                          </span>
                          <span>
                            {d.element && <strong>{d.element}: </strong>}
                            {d.message}
                            {d.hint && <span className="diag-hint"> — {d.hint}</span>}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {tab === "architecture" && model && (
                <ArchitectureView
                  projectId={id}
                  model={model}
                  analysis={result.analysis}
                  diagnostics={diagnostics}
                  text={text}
                  canEdit={canEdit}
                  savedVersion={saved.version}
                  level={archLevel}
                  onLevel={chooseArchLevel}
                  selectedId={selectedId}
                  onSelect={setSelectedId}
                  onApply={applyYaml}
                  onGoto={gotoPath}
                  onOpenFile={(path) => {
                    setPreviewFocus(path);
                    navigate({ page: "project", id, tab: "preview" });
                  }}
                  onStatus={setStatus}
                />
              )}
              {tab === "rules" && <RulesView rules={rules} onGoto={gotoPath} onSelect={setSelectedId} />}
              {tab === "scenarios" && model && <ScenariosView model={model} onGoto={gotoPath} />}
              {tab === "review" && (
                <ReviewView
                  projectId={id}
                  projectName={project?.name ?? "model"}
                  savedYaml={saved.yaml}
                  savedVersion={saved.version}
                  dirty={dirty}
                  canEdit={canEdit}
                  onGoto={gotoPath}
                  text={text}
                  model={result.ok ? model : undefined}
                  analysis={result.ok ? result.analysis : undefined}
                  onApply={applyYaml}
                />
              )}
              {tab === "preview" && <PreviewView projectId={id} version={saved.version} dirty={dirty} focusPath={previewFocus} />}
              {tab === "history" && (
                <HistoryView
                  projectId={id}
                  currentVersion={saved.version}
                  canEdit={canEdit}
                  onRestore={(yaml, v) => {
                    setText(yaml);
                    setMessage(`v${v} に戻す`);
                    navigate({ page: "project", id, tab: "model" });
                  }}
                />
              )}
            </Suspense>
            {"usesAnalysis" in spec && !result.analysis && (
              <p className="error-banner" style={{ margin: 16 }}>
                モデルにエラーがあるため、最後に正しく読めた状態を表示しています。
              </p>
            )}
          </div>
          <footer className="statusbar">
            {errors > 0 ? (
              <span className="sev sev-error" data-tour="status">✕ エラー {errors}</span>
            ) : (
              <span className="sev" data-tour="status" style={{ color: "var(--ok)" }}>
                ✓ 検証OK
              </span>
            )}
            {warnings > 0 && <span className="sev sev-warning">▲ 警告 {warnings}</span>}
            <span>{dirty ? "未保存の変更あり" : `v${saved.version} 保存済み`}</span>
            <span className="muted" aria-live="polite">
              {status}
            </span>
            <div className="spacer" />
            {canEdit && (
              <>
                <input aria-label="変更の説明" placeholder="変更の説明（任意）" value={message} onChange={(e) => setMessage(e.target.value)} style={{ width: 220 }} />
                <button className="primary" data-tour="save-button" disabled={!dirty || modelSync.saving} onClick={() => void save()} title="Ctrl/Cmd + S">
                  保存
                </button>
              </>
            )}
          </footer>
        </section>
        {layout === "inspector" && (
          <Inspector node={selected} model={model} analysis={result.analysis} rules={rules} diagnostics={diagnostics} canEdit={canEdit} onEdit={onEdit} onGoto={gotoPath} onSelectId={setSelectedId} onPropose={(context, aggregate, kind) => setPropose({ context, aggregate, kind })} />
        )}
      </div>
      <Suspense fallback={null}>
        {splitOpen && (
          <SplitFormatDialog
            text={text}
            project={project?.name ?? "model"}
            canEdit={canEdit}
            onClose={() => setSplitOpen(false)}
            onImport={(yaml, msg) => {
              applyYaml(yaml, msg);
              setSplitOpen(false);
            }}
          />
        )}
        {propose && (
          <ProposeDialog
            projectId={id}
            text={text}
            context={propose.context}
            aggregate={propose.aggregate}
            initialKind={propose.kind}
            aiActive={!!ai?.active}
            onClose={() => setPropose(undefined)}
            onApply={(yaml) => {
              applyYaml(yaml, "提案をモデルに適用しました（未保存）。確認して保存してください。");
              setPropose(undefined);
            }}
          />
        )}
      </Suspense>
      {coach && (
        <TutorialCoach
          boardSync={boardSync}
          currentTab={tab}
          draft={result.model}
          saved={savedCheck?.model}
          savedOk={!!savedCheck?.ok}
          savedVersion={saved.version}
          onOpenTab={(t) => navigate({ page: "project", id, tab: t })}
          onClose={() => {
            tutorialStore.hide();
            setCoach(false);
          }}
        />
      )}
      {conflict && (
        <Modal labelledBy="conflict-title" className="modal" onClose={() => session.model.dismissConflict()}>
          <h2 id="conflict-title">ほかの人が先に v{conflict.version} を保存しました</h2>
          <p>あなたの変更はまだ保存されていません。相手の版との差分を確認して、どちらを残すか選んでください。</p>
          <div className="panel" style={{ maxHeight: 320, overflow: "auto" }}>
            <DiffView diff={unifiedDiff("model.ddd.yaml", conflict.value, text)} />
          </div>
          <p className="small muted">− が相手の版、＋ があなたの編集です。</p>
          <div className="row" style={{ flexWrap: "wrap" }}>
            <button
              onClick={() => {
                session.model.takeTheirs();
                setStatus(`v${conflict.version} を読み込みました`);
              }}
            >
              相手の版を読み込む（自分の変更を破棄）
            </button>
            <button className="primary" onClick={() => void session.model.keepMine(message).then(report)}>
              自分の編集を v{conflict.version + 1} として保存
            </button>
            <button className="quiet" onClick={() => session.model.dismissConflict()}>
              閉じて編集を続ける
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}

const levelKey = (projectId: string) => `ddd.arch.level.${projectId}`;

/** The architecture level last shown for a project in this tab of the browser. */
function rememberedLevel(projectId: string): DiagramLevel {
  try {
    return (sessionStorage.getItem(levelKey(projectId)) as DiagramLevel | null) ?? "system";
  } catch {
    return "system";
  }
}

function rememberLevel(projectId: string, level: DiagramLevel): void {
  try {
    sessionStorage.setItem(levelKey(projectId), level);
  } catch {
    // Private mode: the level is not remembered.
  }
}
