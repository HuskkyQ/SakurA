import type { RequirementDraft, RequirementItem, RequirementQuestion } from "../../workflow/types.js";

const kindLabels: Record<RequirementItem["kind"], string> = {
  bug: "Bug 修改",
  feature: "功能新增",
  nfr: "非功能要求",
};

const sourceLabels: Record<RequirementDraft["source"], string> = {
  text: "文字描述",
  image: "从图片观察到",
  mixed: "文字描述与图片观察",
};

export function renderRequirements(draft: RequirementDraft): string {
  const lines = [
    "需求拆解",
    `摘要：${renderText(draft.summary)}`,
    `来源：${sourceLabels[draft.source]}`,
    "",
  ];

  for (const item of draft.items) {
    renderItem(lines, item);
  }

  for (const question of draft.questions) {
    renderQuestion(lines, question);
  }

  lines.push(
    draft.questions.length === 0
      ? "请回复“全部确认”，或回复需确认的需求 ID。"
      : "请回答待确认问题后重新提交需求。",
  );

  return lines.join("\n");
}

function renderItem(lines: string[], item: RequirementItem): void {
  lines.push(`${renderText(item.id)}｜${kindLabels[item.kind]}`, `标题：${renderText(item.title)}`);
  if (item.currentBehavior) lines.push(`当前行为：${renderText(item.currentBehavior)}`);
  if (item.expectedBehavior) lines.push(`期望行为：${renderText(item.expectedBehavior)}`);
  if (item.evidence) lines.push(`证据：${renderText(item.evidence)}`);
  if (item.scope.length > 0) lines.push(`范围：${item.scope.map(renderText).join("、")}`);
  for (const criterion of item.acceptanceCriteria) {
    lines.push(`验收：${renderText(criterion)}`);
  }
  lines.push("");
}

function renderQuestion(lines: string[], question: RequirementQuestion): void {
  lines.push(`${renderText(question.id)}｜待确认`, `问题：${renderText(question.question)}`);
  question.hypotheses.forEach((hypothesis, index) => {
    lines.push(`${String.fromCharCode(65 + index)}. ${renderText(hypothesis)}`);
  });
  lines.push("");
}

function renderText(value: string): string {
  return value
    .replace(/[\r\n\u2028\u2029]+/g, " ↵ ")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, "");
}
