import type { QuestionItem } from "./question.js";

// Preserve the boundaries between labels and write-ins, including commas.
export function answerValues(item: QuestionItem, selected: number[], custom?: string): string[] {
  const labels = selected.map(n => item.choices[n].label);
  if (custom?.trim()) labels.push(custom.trim());
  return labels;
}

// A batch travels as one ordinary reply. Keep the question with each answer
// so duplicate labels such as "Yes" make sense after the form closes.
export function formatAnswers(items: QuestionItem[], selected: number[][], custom: string[] = []) {
  return items.flatMap((item, i) => {
    const answer = answerValues(item, selected[i] ?? [], custom[i]).join(", ");
    return answer ? [items.length === 1 ? answer : `${item.title} — ${answer}`] : [];
  }).join("\n");
}
