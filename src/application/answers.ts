import type { QuestionItem } from "./question.js";

// A batch travels as one ordinary reply. Keep the question with each answer
// so duplicate labels such as "Yes" make sense after the form closes.
export function formatAnswers(items: QuestionItem[], selected: number[][], custom: string[] = []) {
  return items.flatMap(({ title, choices }, i) => {
    const answer = [...(selected[i] ?? []).map(n => choices[n].label), custom[i]?.trim()].filter(Boolean).join(", ");
    return answer ? [items.length === 1 ? answer : `${title} — ${answer}`] : [];
  }).join("\n");
}
