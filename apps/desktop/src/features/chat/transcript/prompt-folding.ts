/** Thresholds above which a user prompt folds by default in the transcript. */
export const USER_PROMPT_FOLD_CHAR_THRESHOLD = 600;
export const USER_PROMPT_FOLD_LINE_THRESHOLD = 8;

/** Count logical lines, ignoring trailing line breaks so an 8-line prompt with a trailing newline stays open. */
export function countPromptLines(text: string): number {
  const normalized = text.replace(/\r\n?/g, "\n").trimEnd();
  if (!normalized) return 0;
  let lines = 1;
  for (let index = 0; index < normalized.length; index += 1) {
    if (normalized.charCodeAt(index) === 10) {
      lines += 1;
    }
  }
  return lines;
}

/** Whether a user prompt should render folded by default behind a Show more toggle. */
export function shouldFoldUserPrompt(text: string): boolean {
  if (!text) return false;
  if (text.length > USER_PROMPT_FOLD_CHAR_THRESHOLD) return true;
  return countPromptLines(text) > USER_PROMPT_FOLD_LINE_THRESHOLD;
}
