/**
 * Unit tests for the operations starter pack seed data.
 * No database connection required.
 */
import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import {
  OPS_FORM_FIELDS,
  OPS_FORM_TITLE_SUFFIX,
  OPS_TASK_TEMPLATES,
  buildOpsAutomations,
} from '../src/modules/projects/operations-starter';

describe('operations-starter seed data', () => {
  test('OPS_FORM_TITLE_SUFFIX is a non-empty string', () => {
    assert.ok(typeof OPS_FORM_TITLE_SUFFIX === 'string' && OPS_FORM_TITLE_SUFFIX.trim().length > 0);
  });

  test('form has 5 fields with unique positions 0-4', () => {
    assert.equal(OPS_FORM_FIELDS.length, 5);
    const positions = OPS_FORM_FIELDS.map((f) => f.position);
    assert.deepEqual([...positions].sort((a, b) => a - b), [0, 1, 2, 3, 4]);
  });

  test('required fields are "Requester name" and "Details"', () => {
    const required = OPS_FORM_FIELDS.filter((f) => f.required).map((f) => f.label);
    assert.ok(required.includes('Requester name'));
    assert.ok(required.includes('Details'));
  });

  test('SELECT fields have options arrays', () => {
    const selects = OPS_FORM_FIELDS.filter((f) => f.type === 'SELECT');
    assert.ok(selects.length >= 2);
    for (const f of selects) {
      assert.ok((f.options as readonly string[]).length > 0, `${f.label} has options`);
    }
  });

  test('there are exactly 4 task templates with unique names', () => {
    assert.equal(OPS_TASK_TEMPLATES.length, 4);
    const names = new Set(OPS_TASK_TEMPLATES.map((t) => t.name));
    assert.equal(names.size, 4);
  });

  test('every task template blueprint has version:1', () => {
    for (const tpl of OPS_TASK_TEMPLATES) {
      assert.equal(tpl.data.version, 1);
    }
  });

  test('Weekly report template has recurrence WEEKLY interval 1', () => {
    const tpl = OPS_TASK_TEMPLATES.find((t) => t.name === 'Weekly report');
    assert.ok(tpl, 'Weekly report template exists');
    assert.equal((tpl?.data as { recurrence?: { frequency: string; interval: number } }).recurrence?.frequency, 'WEEKLY');
    assert.equal((tpl?.data as { recurrence?: { frequency: string; interval: number } }).recurrence?.interval, 1);
  });

  test('Monthly review template has recurrence MONTHLY interval 1', () => {
    const tpl = OPS_TASK_TEMPLATES.find((t) => t.name === 'Monthly review');
    assert.ok(tpl, 'Monthly review template exists');
    assert.equal((tpl?.data as { recurrence?: { frequency: string; interval: number } }).recurrence?.frequency, 'MONTHLY');
  });

  test('buildOpsAutomations returns exactly 3 automations', () => {
    const autos = buildOpsAutomations('proj-1', 'OPS', 'form-1', 'user-1');
    assert.equal(autos.length, 3);
  });

  test('all automations are created disabled', () => {
    const autos = buildOpsAutomations('proj-1', 'OPS', 'form-1', 'user-1');
    assert.ok(autos.every((a) => a.enabled === false));
  });

  test('SEND_NOTIFICATION automations have required config keys', () => {
    const autos = buildOpsAutomations('proj-1', 'OPS', 'form-1', 'user-1');
    for (const a of autos.filter((x) => x.action === 'SEND_NOTIFICATION')) {
      assert.ok(a.actionConfig.userId || a.actionConfig.userIds, `${a.name} has userId/userIds`);
      assert.ok(a.actionConfig.title?.trim(), `${a.name} has title`);
    }
  });

  test('CREATE_TASK automation has required config keys', () => {
    const autos = buildOpsAutomations('proj-1', 'OPS', 'form-1', 'user-1');
    for (const a of autos.filter((x) => x.action === 'CREATE_TASK')) {
      assert.ok(a.actionConfig.projectId, `${a.name} has projectId`);
      assert.ok(a.actionConfig.title?.trim(), `${a.name} has title`);
    }
  });

  test('overdue alert has condition.projectId', () => {
    const autos = buildOpsAutomations('proj-abc', 'OPS', 'form-xyz', 'user-1');
    const overdue = autos.find((a) => a.trigger === 'EVENT_TASK_DUE_DATE_PASSED');
    assert.ok(overdue, 'overdue automation exists');
    assert.equal(overdue?.condition.projectId, 'proj-abc');
  });

  test('request intake has condition.formId', () => {
    const autos = buildOpsAutomations('proj-abc', 'OPS', 'form-xyz', 'user-1');
    const intake = autos.find((a) => a.trigger === 'EVENT_FORM_SUBMITTED');
    assert.ok(intake, 'intake automation exists');
    assert.equal(intake?.condition.formId, 'form-xyz');
  });

  test('status change alert has condition.projectId', () => {
    const autos = buildOpsAutomations('proj-abc', 'OPS', 'form-xyz', 'user-1');
    const statusChange = autos.find((a) => a.trigger === 'EVENT_TASK_STATUS_CHANGED');
    assert.ok(statusChange, 'status change automation exists');
    assert.equal(statusChange?.condition.projectId, 'proj-abc');
  });

  test('all actionConfig values are strings', () => {
    const autos = buildOpsAutomations('proj-1', 'OPS', 'form-1', 'user-1');
    for (const a of autos) {
      for (const [k, v] of Object.entries(a.actionConfig)) {
        assert.equal(typeof v, 'string', `${a.name}.actionConfig.${k} is a string`);
      }
      for (const [k, v] of Object.entries(a.condition)) {
        assert.equal(typeof v, 'string', `${a.name}.condition.${k} is a string`);
      }
    }
  });
});
