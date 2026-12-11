import { describe, expect, test } from "bun:test";
import { applyEdits, parseModel, validateModelText } from "@ddd/core";
import { boardToModel, invokerOf, planFromBoard, planToEdits, sampleBoard, useCaseSkeleton, type Board, type BoardItem } from "../src/discovery.ts";

const sticky = (id: string, kind: BoardItem["kind"], text: string, x: number, y = 0, extra: Partial<BoardItem> = {}): BoardItem => ({ id, kind, text, x, y, w: 160, h: 100, ...extra });
const MODEL = (body: string) => `schema_version: 1\nproject: x\ngeneration:\n  package: x\ncontexts:\n${body}`;

describe("planFromBoard", () => {
  test("reads contexts, aggregates, commands, events, actors and policies off the sample board, without a model", () => {
    const p = planFromBoard(sampleBoard());
    expect(p.contexts.map((c) => [c.name, c.aggregates.map((a) => [a.name, a.commands.map((x) => [x.name, x.events.map((e) => e.name), x.actor ?? null])])])).toEqual([
      ["StaffInvitation", [["Invitation", [["issue_invitation", ["InvitationIssued"], "清掃会社の管理者"], ["revoke_invitation", ["InvitationRevoked"], "清掃会社の管理者"], ["accept_invitation", ["InvitationAccepted"], "スタッフ候補"]]]]],
      ["Notification", [["Notification", [["send_welcome_mail", ["WelcomeMailSent"], null]]]]],
    ]);
    expect(p.policies.map((x) => [x.name, x.eventName, x.eventFrameContext])).toEqual([["send_welcome_mail_on_invitation_accepted", "InvitationAccepted", "StaffInvitation"]]);
    expect(p.missing).toEqual([]);
    expect(p.skipped.map((s) => s.reason)).toEqual(["未解決の論点です", "外部システムはモデルの対象外です", "リードモデルはモデルの対象外です"]);
  });

  test("asks for every name a Japanese board needs, and an explicit name wins", () => {
    const board: Board = { version: 1, frames: [], items: [sticky("a", "aggregate", "招待", 0), sticky("c", "command", "招待を送る", 0, 200), sticky("e", "event", "招待が送られた", 200, 200)], connectors: [{ id: "k1", from: "c", to: "a" }, { id: "k2", from: "c", to: "e" }] };
    expect(planFromBoard(board).missing.map((m) => [m.id, m.kind])).toEqual([["a", "aggregate"], ["e", "event"], ["c", "command"]]);
    const named = planFromBoard(board, { a: "Invitation", c: "send_invitation", e: "InvitationSent" });
    expect(named.missing).toEqual([]);
    expect(named.contexts[0]).toMatchObject({ name: "Core", aggregates: [{ name: "Invitation", commands: [{ name: "send_invitation", events: [{ name: "InvitationSent" }] }] }] });
  });
});

describe("planToEdits", () => {
  test("the edits are exactly what boardToModel applies", () => {
    const model = MODEL("  - name: Other\n    description: kept\n    aggregates: []\n");
    const edits = planToEdits(planFromBoard(sampleBoard()), parseModel(model).model!);
    const applied = applyEdits(model, edits.ops);
    expect(applied.ok && applied.text).toBe(boardToModel(sampleBoard(), model).yaml!);
    expect(validateModelText(applied.ok ? applied.text : "").ok).toBe(true);
  });

  test("a policy's event belongs to the context of the aggregate that emits it, not of the frame it sits in", () => {
    const board = sampleBoard();
    const accepted = board.items.find((i) => i.text.includes("受諾された"))!;
    // Move the event sticky into the Notification frame: it is still emitted by Invitation.
    const notification = board.frames.find((f) => f.title.includes("通知"))!;
    const moved = { ...board, items: board.items.map((i) => (i.id === accepted.id ? { ...i, x: notification.x + 20, y: notification.y + 20 } : i)) };
    const plan = planFromBoard(moved);
    expect(plan.policies[0]!.eventFrameContext).toBe("Notification");
    const model = parseModel(MODEL("  - name: Other\n    aggregates: []\n")).model!;
    const policy = planToEdits(plan, model).ops.find((o) => o.op === "add" && o.path.at(-1) === "policies");
    expect(policy && "value" in policy && (policy.value as { when: string }).when).toBe("StaffInvitation.InvitationAccepted");
  });

  test("does not change the model it is given", () => {
    const yaml = MODEL(
      "  - name: StaffInvitation\n    aggregates: []\n  - name: Notification\n    aggregates: []\nrelationships:\n  - { upstream: StaffInvitation, downstream: Notification, pattern: customer_supplier, events: [] }\n",
    );
    const model = parseModel(yaml).model!;
    const before = JSON.stringify(model);
    const ops = planToEdits(planFromBoard(sampleBoard()), model).ops;
    expect(ops.some((o) => o.op === "add" && o.path[0] === "relationships" && o.path.at(-1) === "events")).toBe(true);
    expect(JSON.stringify(model)).toBe(before);
  });
});

describe("shared use case pieces", () => {
  test("the skeleton loads, invokes, saves and publishes; a creating command creates and returns the id", () => {
    expect(useCaseSkeleton("StaffMember", "suspend", { emits: ["StaffSuspended"] })).toEqual({
      input: [{ name: "staff_member_id", type: "UUID" }],
      steps: [{ load: { aggregate: "StaffMember", by: "staff_member_id", as: "staff_member", not_found: "StaffMemberNotFound" } }, { invoke: { target: "staff_member", operation: "suspend" } }, { save: "staff_member" }, { publish_after_commit: "StaffSuspended" }],
      notFound: "StaffMemberNotFound",
    });
    expect(useCaseSkeleton("StaffMember", "register", { creates: true }).steps.at(-1)).toEqual({ return: "staff_member.id" });
  });

  test("the invoker is found by what the steps run, not by a string that happens to name the operation", () => {
    const model = validateModelText(
      MODEL(`  - name: C
    errors:
      - { name: ANotFound, code: a_not_found, message: x }
    aggregates:
      - name: A
        identity: id
        fields: [{ name: id, type: UUID }, { name: note, type: String, required: false }]
        operations:
          - { name: close }
          - name: annotate
            parameters: [{ name: note, type: String }]
            assign: { note: note }
    use_cases:
      - name: annotate_a
        command: AnnotateA
        input: [{ name: a_id, type: UUID }]
        steps:
          - load: { aggregate: A, by: a_id, as: a, not_found: ANotFound }
          - invoke: { target: a, operation: annotate, args: { note: '"close"' } }
          - save: a
      - name: shut
        command: Shut
        input: [{ name: a_id, type: UUID }]
        steps:
          - load: { aggregate: A, by: a_id, as: a, not_found: ANotFound }
          - invoke: { target: a, operation: close }
          - save: a
`),
    ).model!;
    expect(invokerOf(model.contexts[0]!, "A", "close")?.name).toBe("shut");
    expect(invokerOf(model.contexts[0]!, "A", "reopen")).toBeUndefined();
  });
});
