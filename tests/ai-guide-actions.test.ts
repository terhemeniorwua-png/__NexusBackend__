import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { buildGuideContext, selectGuideSections } from '../src/modules/ai/guide/guide-retrieval';
import { PRODUCT_GUIDE_SECTIONS } from '../src/modules/ai/guide/product-guide';
import { validateActionPayload } from '../src/modules/ai/ai.schemas';

describe('AI guide retrieval', () => {
  test('selects creating-a-project guide for "how do I create a project"', () => {
    const sections = selectGuideSections('how do I create a project');
    assert.ok(sections.length > 0);
    assert.equal(sections[0]?.id, 'creating-a-project');
    assert.match(sections[0]?.title ?? '', /Creating a project/);
  });

  test('applies size cap to guide context', () => {
    const context = buildGuideContext('project task members roles reviews channels forms automations calendar documents files insights', {
      maxChars: 200,
      maxSections: 3,
    });
    assert.ok(context.text.length <= 200);
    assert.ok(context.sources.length <= 3);
  });

  test('guide sections are trusted static docs and do not contain user data', () => {
    const context = buildGuideContext('how do I create a project');
    assert.ok(context.text.includes('Trusted PITERON product guide'));
    assert.ok(context.sources.every((s) => s.type === 'guide' && s.title.startsWith('Guide: ')));
    // Static guide must not include workspace-specific identifiers or user content.
    assert.doesNotMatch(context.text, /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i);
  });

  test('guide covers required product areas', () => {
    const ids = new Set(PRODUCT_GUIDE_SECTIONS.map((s) => s.id));
    for (const required of ['creating-a-project', 'adding-tasks', 'members-and-roles', 'reviews', 'channels', 'forms', 'automations', 'calendar', 'documents', 'files', 'insights']) {
      assert.ok(ids.has(required), `missing guide section ${required}`);
    }
  });
});

describe('AI CREATE_PROJECT payload validation', () => {
  test('accepts valid create project payload', () => {
    const result = validateActionPayload('CREATE_PROJECT', {
      name: 'My Project',
      key: 'MY_PROJ',
      description: 'Desc',
    });
    assert.equal(result.success, true);
  });

  test('rejects missing name/key and bad key format', () => {
    const missing = validateActionPayload('CREATE_PROJECT', { name: 'No key' });
    assert.equal(missing.success, false);

    const badKey = validateActionPayload('CREATE_PROJECT', { name: 'Bad', key: 'bad key!' });
    assert.equal(badKey.success, false);
  });
});
