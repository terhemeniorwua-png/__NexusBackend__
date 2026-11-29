import type { AiSourceReference } from '../../../services/providers/ai';
import { PRODUCT_GUIDE_SECTIONS, PRODUCT_GUIDE_VERSION, type ProductGuideSection } from './product-guide';
import { AI_PRODUCT_NAME } from '../ai-brand';

export interface GuideContext {
  sources: AiSourceReference[];
  text: string;
  version: string;
}

const DEFAULT_MAX_GUIDE_CHARS = 3000;
const MAX_GUIDE_SECTIONS = 3;

function normalize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function scoreSection(section: ProductGuideSection, query: string): number {
  const q = normalize(query);
  if (!q) return 0;
  let score = 0;
  const haystack = normalize(`${section.title} ${section.tags.join(' ')} ${section.body}`);
  for (const tag of section.tags) {
    const t = normalize(tag);
    if (!t) continue;
    if (q.includes(t) || t.includes(q)) score += 5;
    for (const token of t.split(' ').filter(Boolean)) {
      if (token.length > 2 && q.includes(token)) score += 2;
    }
  }
  for (const token of q.split(' ').filter((t) => t.length > 2)) {
    if (haystack.includes(token)) score += 1;
  }
  return score;
}

export function selectGuideSections(
  query: string,
  options: { maxChars?: number; maxSections?: number } = {},
): ProductGuideSection[] {
  const maxChars = options.maxChars ?? DEFAULT_MAX_GUIDE_CHARS;
  const maxSections = options.maxSections ?? MAX_GUIDE_SECTIONS;

  const scored = PRODUCT_GUIDE_SECTIONS
    .map((section) => ({ section, score: scoreSection(section, query) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.section.id.localeCompare(b.section.id));

  const selected: ProductGuideSection[] = [];
  let total = 0;
  for (const { section } of scored) {
    if (selected.length >= maxSections) break;
    const block = formatSection(section);
    if (total + block.length > maxChars && selected.length > 0) break;
    selected.push(section);
    total += block.length;
  }
  return selected;
}

export function formatSection(section: ProductGuideSection): string {
  return `### Guide: ${section.title}\n${section.body}`;
}

export function buildGuideContext(
  query: string,
  options: { maxChars?: number; maxSections?: number } = {},
): GuideContext {
  const sections = selectGuideSections(query, options);
  if (sections.length === 0) {
    return { sources: [], text: '', version: PRODUCT_GUIDE_VERSION };
  }

  const header = `Trusted ${AI_PRODUCT_NAME} product guide (v${PRODUCT_GUIDE_VERSION}). This is product documentation, not user workspace data. Use it only for ${AI_PRODUCT_NAME} product how-to guidance.`;
  const maxChars = options.maxChars ?? DEFAULT_MAX_GUIDE_CHARS;
  const selected: ProductGuideSection[] = [];
  let body = '';

  for (const section of sections) {
    const block = formatSection(section);
    const nextBody = body ? `${body}\n\n${block}` : block;
    const nextText = `${header}\n\n${nextBody}`;
    if (nextText.length > maxChars && selected.length > 0) break;
    selected.push(section);
    body = nextBody;
    if (nextText.length >= maxChars) break;
  }

  let text = `${header}\n\n${body}`;
  if (text.length > maxChars) {
    text = text.slice(0, maxChars);
  }

  const sources: AiSourceReference[] = selected.map((section) => ({
    type: 'guide',
    id: section.id,
    title: `Guide: ${section.title}`,
    snippet: section.body.slice(0, 500),
  }));

  return {
    sources,
    text,
    version: PRODUCT_GUIDE_VERSION,
  };
}
