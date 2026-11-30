import { createHash } from "crypto";
import { SourceType, TagCategory } from "@/generated/prisma/client";
import { parseTag } from "./tag-mapper";
import type { HydrusFileMetadata } from "./types";

const MAX_TITLE_SOURCE_ID_BYTES = 240;
const HASHED_TITLE_SOURCE_ID_PREFIX = "title-sha256:";

/**
 * A file carrying more distinct (accepted) titles than this joins none of
 * its title groups. Hydrus users tag reused promo/announcement images with the
 * title of every work they advertise, and joining such a file to every one of
 * them makes it a page of dozens of unrelated groups (on prod one image
 * carried 95 titles, another sat in 108 groups). Measured on prod (Nov 2026,
 * ~143k titled files): 98% carry 1-2 distinct titles; files with 3-10 are a
 * mix of promo sheets and genuine pages whose title was tagged in several
 * translations/spellings (the "王様ゲーム茶会" DLC pages carry 10, "concealed:
 * fitness ball" carries 5), so a lower cap would drop real pages from real
 * works; every one of the 22 files above 10 is a promo/thank-you sheet or a
 * series index card (11 to 204 titles).
 */
export const MAX_TITLE_GROUPS_PER_FILE = 10;

/**
 * Version of the title-grouping rules. Bump it whenever a change to this file
 * would group existing files differently: the next sync then regroups the
 * stored title tags of every post (see reconcileTitleGroups) instead of
 * leaving groups built under the old rules in place.
 */
export const TITLE_GROUP_RULES_VERSION = 2;

export interface TitleGroupingOptions {
  /** Extra placeholder titles, already in {@link titleComparisonKey} form. */
  extraPlaceholders?: ReadonlySet<string>;
}

export interface TitleGroup {
  sourceType: typeof SourceType.TITLE;
  sourceId: string; // Lowercased normalized title, or a bounded SHA-256 key for very long titles.
  normalizedTitle: string;
  position: number;
}

// Patterns that indicate page numbering at the end of a title
const PAGE_NUMBER_PATTERNS: RegExp[] = [
  // Fraction format: "7/10", "1/5"
  /\s*\d+\s*\/\s*\d+\s*$/,
  // Parentheses: "(1)", "(01)", "( 2 )"
  /\s*\(\s*\d+\s*\)\s*$/,
  // Brackets: "[1]", "[01]"
  /\s*\[\s*\d+\s*\]\s*$/,
  // Suffix with separator: "- 1", "_ 02"
  /\s*[-_]\s*\d+\s*$/i,
  // Common sequence words: part, page, chapter, volume, episode, etc.
  /\s+(?:part|page|p|pg|no|#|chapter|chap|ch|volume|vol|v|episode|ep|e)\s*\.?\s*\d+\s*$/i,
  // Separator + sequence word: "- Part 1", "- Chapter 2"
  /\s*[-_]\s*(?:part|page|p|pg|no|#|chapter|chap|ch|volume|vol|v|episode|ep|e)\s*\.?\s*\d+\s*$/i,
  // Trailing digits with space: "Title 01", "Title 1"
  /\s+0*\d{1,3}\s*$/,
  // Common Japanese page indicators: "その1", "第1話"
  /\s*(?:その|第)\s*\d+\s*(?:話|章|部)?\s*$/,
];

// Patterns to extract the page number from the end
const PAGE_NUMBER_EXTRACTORS: { pattern: RegExp; group: number }[] = [
  { pattern: /(\d+)\s*\/\s*\d+\s*$/, group: 1 }, // "7/10" -> 7
  { pattern: /\(\s*(\d+)\s*\)\s*$/, group: 1 }, // "(1)" -> 1
  { pattern: /\[\s*(\d+)\s*\]\s*$/, group: 1 }, // "[1]" -> 1
  { pattern: /[-_]\s*(?:part|page|p|pg|no|#|chapter|chap|ch|volume|vol|v|episode|ep|e)\s*\.?\s*(\d+)\s*$/i, group: 1 }, // "- Chapter 1" -> 1
  { pattern: /(?:part|page|p|pg|no|#|chapter|chap|ch|volume|vol|v|episode|ep|e)\s*\.?\s*(\d+)\s*$/i, group: 1 }, // "chapter 3" -> 3
  { pattern: /[-_]\s*(\d+)\s*$/, group: 1 }, // "- 1" -> 1
  { pattern: /\s+0*(\d{1,3})\s*$/, group: 1 }, // "Title 01" -> 1
  { pattern: /(?:その|第)\s*(\d+)/, group: 1 }, // "その1" -> 1
];

// A title that ends in a calendar date ("twitterまとめ2021/06/06",
// "納品2024/05") names one dated release; its trailing digits are not a page
// number, and stripping them as a "06/06" fraction would merge every date of
// a year into one group.
const DATE_SUFFIX = /(?:19|20)\d{2}\s*[/.\-年]\s*\d{1,2}(?:\s*[/.\-月]\s*\d{1,2}\s*日?)?\s*$/;

// Separators that only make sense between a title and a page number
// ("The Loop - 1/2", "Mol: 3", "develop (2) / 3").
const SEPARATOR_CHARS = String.raw`\-‐–—―_:：/／|｜,，、;；#＃`;
// Left behind once a page number is removed: "The Loop -" -> "The Loop".
const TRAILING_SEPARATORS = new RegExp(`[\\s${SEPARATOR_CHARS}]+$`, "u");
// A separator dangling after whitespace is never part of a title, even when no
// page number was removed ("tocs -", "kurokawa kidnapped /"). A separator glued
// to a word is kept: it can be decoration ("the mummy -origin-", "re-begin-").
const SPACED_TRAILING_SEPARATORS = new RegExp(`\\s+[${SEPARATOR_CHARS}]+$`, "u");
// An opening bracket at the very end is always a leftover ("Foo (", "Bar 【").
const DANGLING_OPENERS = /[\s([{（［｛【「『〈《]+$/u;

// A dash-wrapped suffix ("the mummy -origin-", "-その3-") is decoration.
const DASH_WRAPPED_SUFFIX = /(?:^|\s)-[^\s-](?:[^-]*[^\s-])?-$/u;

function stripTrailingSeparators(title: string, pageNumberRemoved: boolean): string {
  let result = title;
  for (;;) {
    if (DASH_WRAPPED_SUFFIX.test(result)) return result;
    const before = result;
    result = result.replace(DANGLING_OPENERS, "");
    result = result.replace(pageNumberRemoved ? TRAILING_SEPARATORS : SPACED_TRAILING_SEPARATORS, "");
    result = result.trimEnd();
    if (result === before) return result;
  }
}

/**
 * Normalize a title by stripping page numbers and the separators they leave.
 * Returns the base title suitable for grouping.
 */
export function normalizeTitle(title: string): { baseTitle: string; position: number } {
  const trimmed = title.trim().replace(/\s+/g, " ");
  if (DATE_SUFFIX.test(trimmed)) {
    return { baseTitle: stripTrailingSeparators(trimmed, false), position: 0 };
  }

  // Extract position number before stripping (1-indexed, matching user expectations)
  let position = 0;
  for (const { pattern, group } of PAGE_NUMBER_EXTRACTORS) {
    const match = trimmed.match(pattern);
    if (match && match[group]) {
      position = parseInt(match[group], 10);
      break;
    }
  }

  // Strip page number patterns
  let normalized = trimmed;
  for (const pattern of PAGE_NUMBER_PATTERNS) {
    normalized = normalized.replace(pattern, "");
  }
  const pageNumberRemoved = normalized !== trimmed;

  // Final trim and normalize whitespace
  normalized = stripTrailingSeparators(normalized.trim().replace(/\s+/g, " "), pageNumberRemoved);

  return { baseTitle: normalized, position };
}

/**
 * Placeholder "titles" that label a file rather than name a work. Every file
 * an artist leaves untitled, every commission and every sketch would otherwise
 * collapse into one giant group ("untitled" had 856 members on prod, the
 * largest group of all). Compared after {@link titleComparisonKey}, so case,
 * width and surrounding brackets/punctuation do not matter ("【skeb】",
 * "[Commission]", "Untitled").
 */
const PLACEHOLDER_TITLES = new Set<string>([
  // "untitled" in the languages present in the library
  "untitled", "untitle", "no title", "notitle", "no name", "noname", "title",
  "無題", "无题", "無標題", "无标题", "タイトルなし", "題名なし", "제목 없음", "제목없음", "무제",
  "sans titre", "sin título", "sin titulo", "ohne titel", "senza titolo", "sem título",
  "без названия", "без имени",
  // commissions/requests
  "commission", "commissions", "comm", "comms", "commission work", "request", "requests",
  "skeb", "skeb依頼絵", "依頼", "依頼絵", "依頼品", "リクエスト", "コミッション",
  "委托", "委託", "委托图", "约稿", "约稿图", "稿件", "私人稿件", "リク絵",
  // sketches, doodles, dumps
  "sketch", "sketches", "doodle", "doodles", "wip", "rkgk", "落書き", "らくがき", "ラクガキ",
  "まとめ", "ログ", "ろぐ", "log", "練習", "practice", "息抜き", "おえかき", "お絵かき",
  // "my OC", "new work"
  "うちのこ", "うちの子", "oc", "新作", "しんさく",
  // generic media words
  "image", "images", "img", "pic", "pics", "picture", "illust", "illustration",
  "イラスト", "art", "artwork", "fanart", "fan art",
]);

/**
 * Comparison form of a title: NFKC (full-width -> ASCII), lowercased,
 * surrounding punctuation/symbols/brackets removed, whitespace and
 * underscores collapsed. Used to match placeholder titles and tag names.
 */
export function titleComparisonKey(title: string): string {
  return title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/_/g, " ")
    .replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, "")
    .replace(/\s+/g, " ");
}

/** Whether a normalized base title is a placeholder that labels files rather than naming a work. */
export function isPlaceholderTitle(baseTitle: string, extraPlaceholders?: ReadonlySet<string>): boolean {
  const key = titleComparisonKey(baseTitle);
  // No letters at all: "...", "???", "2023".
  if (!/\p{L}/u.test(key)) return true;
  return PLACEHOLDER_TITLES.has(key) || (extraPlaceholders?.has(key) ?? false);
}

/**
 * Parse a user-maintained stoplist (one title per line) into sorted, unique
 * comparison keys. Blank lines are ignored.
 */
export function parseTitleStoplist(text: string): string[] {
  const keys = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const key = titleComparisonKey(line);
    if (key) keys.add(key);
  }
  return [...keys].sort();
}

/**
 * Remove the separators a page number leaves behind from the end of a text
 * ("The Loop -" -> "The Loop"). Used to carry a translation over when a title
 * group is renamed by exactly that normalisation.
 */
export function stripTitleSeparators(text: string): string {
  return stripTrailingSeparators(text.trim(), true);
}

/**
 * Derive the stable sourceId for a title group from its normalized title.
 *
 * Historically this hashed the title with a 32-bit djb2 hash, but at ~65k
 * distinct title groups that has a ~50% chance of at least one collision
 * (birthday bound), which would silently merge two unrelated series into one
 * group. Using the lowercased normalized title directly is collision-free for
 * normal title sizes.
 *
 * PostgreSQL btree indexes cannot store arbitrarily large TEXT keys, so titles
 * above 240 UTF-8 bytes are represented as `title-sha256:<hex digest>`. That
 * keeps the `(sourceType, sourceId)` unique index safely bounded while retaining
 * a deterministic, collision-resistant key. Lowercasing matches the previous
 * hash input (`baseTitle.toLowerCase()`), so two titles differing only in case
 * still map to the same group, exactly as before.
 *
 * The migration 20260610000000_widen_title_group_sourceid backfills existing
 * rows from this same scheme.
 */
export function deriveTitleSourceId(normalizedTitle: string): string {
  const lowercasedTitle = normalizedTitle.toLowerCase();

  if (Buffer.byteLength(lowercasedTitle, "utf8") <= MAX_TITLE_SOURCE_ID_BYTES) {
    return lowercasedTitle;
  }

  return `${HASHED_TITLE_SOURCE_ID_PREFIX}${createHash("sha256")
    .update(lowercasedTitle)
    .digest("hex")}`;
}

/**
 * Parse a title tag to extract title group information.
 * Returns null if the title is too short or doesn't look groupable.
 */
function parseTitleGroup(title: string, extraPlaceholders?: ReadonlySet<string>): TitleGroup | null {
  const { baseTitle, position } = normalizeTitle(title);

  // Skip if base title is too short
  if (baseTitle.length < 3) {
    return null;
  }

  // Skip placeholders ("untitled", "commission") and titles without letters
  if (isPlaceholderTitle(baseTitle, extraPlaceholders)) {
    return null;
  }

  return {
    sourceType: SourceType.TITLE,
    sourceId: deriveTitleSourceId(baseTitle),
    normalizedTitle: baseTitle,
    position,
  };
}

/**
 * Names a character tag answers to: the tag itself, without its series
 * qualifier ("noel (hololive)" -> "noel") and its quoted nickname
 * ('hana "d.va" song' -> "d.va").
 */
function characterNameVariants(name: string): string[] {
  const variants = [name];
  const unqualified = name.replace(/\s*\([^()]*\)\s*$/, "");
  if (unqualified && unqualified !== name) variants.push(unqualified);
  for (const match of name.matchAll(/"([^"]+)"/g)) variants.push(match[1]);
  return variants;
}

/** Current display tags of a file across all tag services, in service order. */
function* currentDisplayTags(metadata: HydrusFileMetadata): Generator<string> {
  if (!metadata.tags || typeof metadata.tags !== "object") return;

  for (const serviceTags of Object.values(metadata.tags)) {
    if (!serviceTags?.display_tags) continue;

    const currentTags = serviceTags.display_tags["0"];
    if (!Array.isArray(currentTags)) continue;

    for (const tag of currentTags) {
      if (typeof tag === "string") yield tag;
    }
  }
}

/** A known page number beats none; otherwise the smaller one wins. */
function isBetterPosition(candidate: number, current: number): boolean {
  return candidate > 0 && (current === 0 || candidate < current);
}

interface FileTitleTags {
  titles: string[];
  pagePosition: number; // 1-indexed from a page: tag, 0 when absent
  characterKeys: Set<string>; // comparison keys of the file's character tags
}

/** Read the title:, page: and character tags of a file in one pass. */
function readFileTitleTags(tags: Iterable<string>): FileTitleTags {
  const result: FileTitleTags = { titles: [], pagePosition: 0, characterKeys: new Set() };

  for (const tag of tags) {
    const lower = tag.toLowerCase();

    // Match title: namespace (case insensitive)
    if (lower.startsWith("title:")) {
      const title = tag.substring(6).trim();
      if (title) {
        result.titles.push(title);
      }
      continue;
    }

    // Match page: namespace (case insensitive); the smallest valid one wins,
    // independent of tag order
    if (lower.startsWith("page:")) {
      const pageNum = parseInt(tag.substring(5).trim(), 10);
      if (!isNaN(pageNum) && isBetterPosition(pageNum, result.pagePosition)) {
        result.pagePosition = pageNum; // Keep as 1-indexed (user's source of truth)
      }
      continue;
    }

    const parsed = parseTag(tag);
    if (parsed.category === TagCategory.CHARACTER && parsed.name) {
      for (const name of characterNameVariants(parsed.name)) {
        result.characterKeys.add(titleComparisonKey(name));
      }
    }
  }

  return result;
}

/**
 * Extract title groups from Hydrus file metadata.
 * Returns all valid title groups found in title: tags.
 * Uses page: tag for position if available, otherwise parses from title.
 *
 * Rejected (the file simply joins no group for that title):
 * - placeholders and letterless titles (see {@link isPlaceholderTitle});
 * - a title that is just the name of a character tagged on the same file
 *   ("bowsette", "tifa lockhart"): artists title single illustrations after
 *   their subject, so the "group" would be every picture of that character;
 * - every title of a file carrying more than {@link MAX_TITLE_GROUPS_PER_FILE}
 *   distinct accepted titles (a reused promo image).
 */
export function extractTitleGroups(
  metadata: HydrusFileMetadata,
  options: TitleGroupingOptions = {}
): TitleGroup[] {
  return extractTitleGroupsFromTags(currentDisplayTags(metadata), options);
}

/**
 * {@link extractTitleGroups} over raw Hydrus tag strings ("title:...",
 * "page:3", "character:..."); lets stored tags be regrouped without Hydrus.
 */
export function extractTitleGroupsFromTags(
  tags: Iterable<string>,
  options: TitleGroupingOptions = {}
): TitleGroup[] {
  const { titles, pagePosition, characterKeys } = readFileTitleTags(tags);
  const groups: TitleGroup[] = [];
  const seen = new Map<string, TitleGroup>();

  for (const title of titles) {
    const group = parseTitleGroup(title, options.extraPlaceholders);
    if (!group) continue;
    const existing = seen.get(group.sourceId);
    if (existing) {
      // Several spellings of one title ("Work", "Work - pg2"): keep the
      // smallest page number any of them carries, so the result does not
      // depend on tag order (Hydrus services vs stored tags).
      if (pagePosition === 0 && isBetterPosition(group.position, existing.position)) {
        existing.position = group.position;
      }
      continue;
    }
    if (characterKeys.has(titleComparisonKey(group.normalizedTitle))) continue;
    // Use page: tag position if available, otherwise use parsed position from title
    const accepted = { ...group, position: pagePosition > 0 ? pagePosition : group.position };
    seen.set(group.sourceId, accepted);
    groups.push(accepted);
  }

  if (groups.length > MAX_TITLE_GROUPS_PER_FILE) {
    return [];
  }

  return groups;
}
