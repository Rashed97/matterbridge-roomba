import { describe, expect, it } from 'vitest';
import { classifyRobotFamily } from '../src/roombaConnection.js';

describe('classifyRobotFamily', () => {
  it('treats a j7/j8/j9 without tank or pad fields as vacuum-only (issue #1)', () => {
    for (const sku of ['j715020', 'j755020', 'j855020', 'j955020', 's955020', 'i755020']) {
      expect(classifyRobotFamily({ sku })).toBe('vacuum');
    }
  });

  it('treats the same models as Combo once they report a tank or pad', () => {
    expect(classifyRobotFamily({ sku: 'j755020', tankLvl: 0 })).toBe('combo');
    expect(classifyRobotFamily({ sku: 'j955020', mopReady: { tankPresent: false } })).toBe('combo');
    expect(classifyRobotFamily({ sku: 'j755020', detectedPad: 'reusableWet' })).toBe('combo');
  });

  it('keeps j5/j6 swappable whichever tool is installed', () => {
    expect(classifyRobotFamily({ sku: 'j517020' })).toBe('swappable');
    expect(classifyRobotFamily({ sku: 'j517020', tankLvl: 80 })).toBe('swappable');
  });

  it('classifies the rest by SKU, falling back to the configured model', () => {
    expect(classifyRobotFamily({ sku: 'm613340' })).toBe('mop');
    expect(classifyRobotFamily({}, { model: 'm613340' })).toBe('mop');
    expect(classifyRobotFamily({ sku: 'i355020' })).toBe('vacuum');
    expect(classifyRobotFamily({ sku: 'R981040' })).toBe('unknown');
    expect(classifyRobotFamily({})).toBe('unknown');
  });

  it('lets robotType override detection', () => {
    expect(classifyRobotFamily({ sku: 'j755020' }, { robotType: 'combo' })).toBe('combo');
    expect(classifyRobotFamily({ sku: 'j755020', tankLvl: 5 }, { robotType: 'vacuum' })).toBe('vacuum');
    expect(classifyRobotFamily({ sku: 'm613340' }, { robotType: 'auto' })).toBe('mop');
  });
});
