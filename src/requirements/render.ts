import type { RequirementDraft, RequirementItem, RequirementQuestion } from "../workflow/types.js";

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
    `摘要：${draft.summary}`,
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
  lines.push(`${item.id}｜${kindLabels[item.kind]}`, `标题：${item.title}`);
  if (item.currentBehavior) lines.push(`当前行为：${item.currentBehavior}`);
  if (item.expectedBehavior) lines.push(`期望行为：${item.expectedBehavior}`);
  if (item.evidence) lines.push(`证据：${item.evidence}`);
  if (item.scope.length > 0) lines.push(`范围：${item.scope.join("、")}`);
  for (const criterion of item.acceptanceCriteria) {
    lines.push(`验收：${criterion}`);
  }
  lines.push("");
}

function renderQuestion(lines: string[], question: RequirementQuestion): void {
  lines.push(`${question.id}｜待确认`, `问题：${question.question}`);
  question.hypotheses.forEach((hypothesis, index) => {
    lines.push(`${String.fromCharCode(65 + index)}. ${hypothesis}`);
  });
  lines.push("");
}
