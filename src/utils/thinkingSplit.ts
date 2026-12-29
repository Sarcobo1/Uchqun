const THINK_CLOSE = '</think>';
// Qwen models use `<think>`/`</think>`; some chat templates may use a
// `<think>` prefix. Accept either so the split works regardless of which
// template the bundled model ships.
const THINK_OPEN_VARIANTS = [' thinking', ' thinking'];

const stripThinkOpen = (text: string): string => {
  for (const variant of THINK_OPEN_VARIANTS) {
    if (text.startsWith(variant)) {
      return text.slice(variant.length);
    }
  }
  return text;
};

const partialSuffixMatch = (text: string, pattern: string): number => {
  const max = Math.min(text.length, pattern.length - 1);
  for (let n = max; n > 0; n--) {
    if (text.endsWith(pattern.slice(0, n))) {
      return n;
    }
  }
  return 0;
};

/**
 * Split a raw reply into the visible answer and the reasoning inside
 * <think>...</think>. With thinking on, the prompt already ends with
 * `<think>\n`, so the stream starts inside the thinking block. Partial tag
 * tails are held back so a split tag never shows in the answer.
 */
export const splitThinking = (
  raw: string,
  thinking: boolean,
): {content: string; reasoning: string} => {
  let text = stripThinkOpen(raw);
  if (thinking) {
    const close = text.indexOf(THINK_CLOSE);
    if (close >= 0) {
      return {
        reasoning: text.slice(0, close),
        content: text.slice(close + THINK_CLOSE.length).replace(/^\s+/, ''),
      };
    }
    const keep = partialSuffixMatch(text, THINK_CLOSE);
    return {
      reasoning: text.slice(0, text.length - keep),
      content: '',
    };
  }
  let reasoning = '';
  let content = '';
  let rest = text;
  // A bare closing tag means the prompt opened the think block already.
  // Find the earliest opening marker among the variants.
  const findOpen = (s: string): number => {
    let best = -1;
    for (const variant of THINK_OPEN_VARIANTS) {
      const idx = s.indexOf(variant);
      if (idx >= 0 && (best < 0 || idx < best)) {
        best = idx;
      }
    }
    return best;
  };
  const openLen = (s: string, idx: number): number => {
    for (const variant of THINK_OPEN_VARIANTS) {
      if (s.startsWith(variant, idx)) {
        return variant.length;
      }
    }
    return 0;
  };
  const firstOpen = findOpen(rest);
  const firstClose = rest.indexOf(THINK_CLOSE);
  if (firstClose >= 0 && (firstOpen < 0 || firstClose < firstOpen)) {
    reasoning += rest.slice(0, firstClose);
    rest = rest.slice(firstClose + THINK_CLOSE.length);
  }
  while (rest.length > 0) {
    const open = findOpen(rest);
    if (open < 0) {
      const keep = partialSuffixMatch(rest, THINK_CLOSE);
      // Hold back a partial THINK_CLOSE suffix; the rest is content.
      let hold = 0;
      for (const variant of THINK_OPEN_VARIANTS) {
        const k = partialSuffixMatch(rest, variant);
        if (k > hold) {
          hold = k;
        }
      }
      const keepOpen = hold;
      content += rest.slice(0, rest.length - Math.max(keep, keepOpen));
      break;
    }
    content += rest.slice(0, open);
    const len = openLen(rest, open);
    const after = rest.slice(open + len);
    const close = after.indexOf(THINK_CLOSE);
    if (close < 0) {
      const keep = partialSuffixMatch(after, THINK_CLOSE);
      // When thinking is off the model may still wrap its answer in an
      // unclosed <think> block; treat that trailing text as the answer so it
      // is not trapped in the reasoning bubble.
      content += after.slice(0, after.length - keep);
      break;
    }
    reasoning += after.slice(0, close);
    rest = after.slice(close + THINK_CLOSE.length);
  }
  return {content, reasoning};
};
