/**
 * Decides one source language for a whole page from writing-system evidence in its OCR text.
 *
 * Why this exists: the pipeline used to pass the literal phrase "the detected source language"
 * to the model and let it re-decide per batch, then fall back to a Chinese assumption downstream.
 * Measured on the real page shapes (scripts/fixtures/matrix), that path returns the source text
 * unchanged for whole Chinese batches: `auto` failed 10/18 slots on Chinese dialogue while a
 * declared `zh` failed 0/18. Deciding once per page, before the prompt is built, removes that
 * class of failure without adding a model, a request, or a token.
 *
 * The rules are ordered so that the cheapest, most certain evidence wins and everything
 * ambiguous abstains rather than guessing:
 *   1. Kana above `KANA_SHARE_FOR_JAPANESE`, together with evidence that it is actually Japanese
 *      text: hiragana anywhere, or a page this kana-dense that katakana alone carries it. The share
 *      floor alone was not enough, because Chinese manhua names a product `コーヒー` — four kana
 *      against a whole page of Han clears 1% and relabels the page, which is the failure this
 *      module exists to prevent. Hiragana is uniquely Japanese; katakana is not.
 *   2. Hangul means Korean.
 *   3. A page may resolve to a CJK language only when CJK letters are at least
 *      `MIN_CJK_SHARE_FOR_PAGE_RESOLUTION` of its Unicode letters. OCR emits the occasional stray
 *      Han glyph on an English page, and the old "any Han means Chinese" rule relabelled it.
 *   4. Han characters without Japanese evidence means Chinese. This is the one assumption kept on
 *      purpose: it is the only reading that helps the dominant Han-only manhua page, and the gate
 *      above already protects every Japanese page whose dialogue uses kana, which is essentially
 *      all of them (kana is roughly half the characters in ordinary Japanese prose).
 *   5. Anything else abstains, leaving the caller's undeclared path untouched.
 *
 * @module
 */

/** Minimum share of kana among a page's letters before the page is treated as Japanese. */
export const KANA_SHARE_FOR_JAPANESE = 0.01;

/**
 * Share of kana that lets a page with no hiragana still count as Japanese.
 *
 * Only katakana-heavy pages with nothing else in them reach this — a page of sound effects
 * (`ドドドド`, `ゴゴゴ`) — so the bar is high enough that a katakana word inside Chinese dialogue
 * cannot reach it (four kana against thirty Han is ~0.12).
 */
export const KATAKANA_SHARE_FOR_JAPANESE = 0.15;

/**
 * Minimum share of a page's Unicode letters written in CJK before the page can resolve to
 * Japanese, Korean, or Chinese.
 *
 * OCR occasionally reads a stylized glyph, logo, or background mark as Han on an otherwise Latin
 * page. Resolving on any single match labelled a 100-letter English page as Chinese and told the
 * translator the wrong source language. A real CJK page is overwhelmingly CJK, so 15% keeps it
 * while a stray glyph or two on a Latin page abstains.
 */
export const MIN_CJK_SHARE_FOR_PAGE_RESOLUTION = 0.15;

/** Why a page resolved to its language, kept for logs so a wrong decision is traceable. */
export type PageLanguageEvidence = 'kana' | 'hangul' | 'han-only' | 'abstained';

/** Result of a page-level source-language decision. */
export interface PageLanguageDecision {
  /** Resolved language id, or null when the evidence did not settle it. */
  langId: string | null;
  /** Which rule produced the decision. */
  evidence: PageLanguageEvidence;
}

/**
 * Dominant writing system detected on a page.
 *
 * `langId` is filled only when the script names one language for the pipeline (`ja`, `ko`, `zh`,
 * `th`). Latin, Cyrillic, and Arabic each span several languages, so those results report the
 * script and leave the language undeclared rather than guessing.
 */
export interface PageScriptDetection {
  /** Detected script family. */
  script: 'ja' | 'ko' | 'zh' | 'th' | 'cyrillic' | 'arabic' | 'latin' | 'unknown';
  /** Language id for a script that names one language, or null when it does not. */
  langId: string | null;
  /** Human-readable script label for logs and diagnostics. */
  label: string;
}

/** Hiragana and katakana, including the halfwidth block and the katakana middle dot. */
const KANA_PATTERN = /[\u3040-\u30ff\u31f0-\u31ff\uff66-\uff9f]/g;

/** Hiragana only: the block Chinese text does not borrow from, unlike katakana names. */
const HIRAGANA_PATTERN = /[\u3040-\u309f]/g;

/** Precomposed Hangul syllables, conjoining jamo, and compatibility jamo. */
const HANGUL_PATTERN = /[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/g;

/** CJK unified ideographs plus the compatibility and extension-A blocks OCR can emit. */
const HAN_PATTERN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;

/** Every Unicode letter: the denominator for page-level script shares. */
const LETTER_PATTERN = /\p{L}/gu;

/** Latin-script letters: the lookahead keeps script marks out of the letter counts. */
const LATIN_PATTERN = /(?=\p{L})\p{Script=Latin}/gu;

/** Thai-script letters. */
const THAI_PATTERN = /(?=\p{L})\p{Script=Thai}/gu;

/** Cyrillic-script letters. */
const CYRILLIC_PATTERN = /(?=\p{L})\p{Script=Cyrillic}/gu;

/** Arabic-script letters. */
const ARABIC_PATTERN = /(?=\p{L})\p{Script=Arabic}/gu;

/** Display label for every page script the detector can report. */
const PAGE_SCRIPT_LABELS: Record<PageScriptDetection['script'], string> = {
  ja: 'Japanese',
  ko: 'Korean',
  zh: 'Chinese',
  th: 'Thai',
  cyrillic: 'Cyrillic',
  arabic: 'Arabic',
  latin: 'Latin',
  unknown: 'Unknown',
};

/**
 * Counts characters matching a pattern.
 *
 * @param text - Text to inspect.
 * @param pattern - Global-flagged pattern to count.
 * @returns Number of matching characters.
 */
function countMatches(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

/**
 * Counts the writing systems page-level detection can recognize.
 *
 * @param text - Joined page text.
 * @returns Letter counts per script and the total number of Unicode letters.
 */
function countPageScripts(text: string): {
  totalLetters: number;
  kana: number;
  hiragana: number;
  hangul: number;
  han: number;
  thai: number;
  cyrillic: number;
  arabic: number;
  latin: number;
} {
  return {
    totalLetters: countMatches(text, LETTER_PATTERN),
    kana: countMatches(text, KANA_PATTERN),
    hiragana: countMatches(text, HIRAGANA_PATTERN),
    hangul: countMatches(text, HANGUL_PATTERN),
    han: countMatches(text, HAN_PATTERN),
    thai: countMatches(text, THAI_PATTERN),
    cyrillic: countMatches(text, CYRILLIC_PATTERN),
    arabic: countMatches(text, ARABIC_PATTERN),
    latin: countMatches(text, LATIN_PATTERN),
  };
}

/**
 * Resolves one source language for a page from its recognized lines.
 *
 * Callers pass every line of the page, not one batch: the whole point is that a one-word bubble
 * inherits the evidence of the dialogue around it.
 *
 * @param texts - Recognized lines of the page, in reading order.
 * @returns The resolved language and the rule that decided it; `langId` is null when abstained.
 */
export function resolvePageSourceLanguage(texts: readonly string[]): PageLanguageDecision {
  const joined = texts.join('\n');
  const { kana, hiragana, hangul, han, totalLetters } = countPageScripts(joined);
  if (totalLetters === 0) return { langId: null, evidence: 'abstained' };
  const cjkShare = (kana + hangul + han) / totalLetters;

  // A real CJK page is overwhelmingly CJK. Requiring this share keeps a stray OCR Han glyph on a
  // Latin page from labelling the whole page Chinese.
  if (cjkShare >= MIN_CJK_SHARE_FOR_PAGE_RESOLUTION) {
    // Japanese first: kana is decisive once there is evidence it is Japanese text rather than a
    // transcription of a foreign word. Hiragana settles it outright; katakana has to be dense enough
    // that the page is effectively written in it.
    const kanaShare = kana / Math.max(1, kana + han);
    const japaneseEvidence =
      hiragana > 0 || kanaShare >= KATAKANA_SHARE_FOR_JAPANESE;
    if (kana > 0 && kanaShare >= KANA_SHARE_FOR_JAPANESE && japaneseEvidence) {
      return { langId: 'ja', evidence: 'kana' };
    }
    if (hangul > 0) return { langId: 'ko', evidence: 'hangul' };
    if (han > 0) return { langId: 'zh', evidence: 'han-only' };
  }
  return { langId: null, evidence: 'abstained' };
}

/**
 * Builds the public detection result for one script.
 *
 * @param script - Script to describe.
 * @returns Detection result with its language hint and display label.
 */
function toPageScriptDetection(script: PageScriptDetection['script']): PageScriptDetection {
  const langId = script === 'ja' || script === 'ko' || script === 'zh' || script === 'th' ? script : null;
  return { script, langId, label: PAGE_SCRIPT_LABELS[script] };
}

/**
 * Detects the dominant writing system on a page without claiming a language it cannot prove.
 *
 * CJK pages reuse {@link resolvePageSourceLanguage}, including its share floor and kana evidence,
 * and only when their letters strictly outnumber every other script on the page. Other scripts are
 * compared by letter count and resolve only when one script has strictly more letters than every
 * other script, including letters outside the supported set. Mixed, short, or unsupported pages
 * therefore abstain instead of picking an arbitrary script.
 *
 * @param texts - Recognized lines of the page, in reading order.
 * @returns The dominant script, its language hint when unambiguous, and a display label.
 */
export function detectDominantPageScript(texts: readonly string[]): PageScriptDetection {
  const counts = countPageScripts(texts.join('\n'));
  const cjkLetters = counts.kana + counts.hangul + counts.han;
  const unclassifiedLetters = Math.max(
    0,
    counts.totalLetters - cjkLetters - counts.thai - counts.cyrillic - counts.arabic - counts.latin,
  );
  const cjkDecision = resolvePageSourceLanguage(texts);
  const cjkDominant = cjkLetters > counts.latin
    && cjkLetters > counts.thai
    && cjkLetters > counts.cyrillic
    && cjkLetters > counts.arabic
    && cjkLetters > unclassifiedLetters;
  if (cjkDominant && (cjkDecision.langId === 'ja' || cjkDecision.langId === 'ko' || cjkDecision.langId === 'zh')) {
    return toPageScriptDetection(cjkDecision.langId);
  }

  const candidates = [
    ['th', counts.thai],
    ['cyrillic', counts.cyrillic],
    ['arabic', counts.arabic],
    ['latin', counts.latin],
  ] as const;
  const [topScript, topCount] = candidates.reduce((top, candidate) => candidate[1] > top[1] ? candidate : top);
  if (topCount === 0) return toPageScriptDetection('unknown');

  const dominant = topCount > cjkLetters
    && topCount > unclassifiedLetters
    && candidates.every(([script, count]) => script === topScript || count < topCount);
  return toPageScriptDetection(dominant ? topScript : 'unknown');
}
