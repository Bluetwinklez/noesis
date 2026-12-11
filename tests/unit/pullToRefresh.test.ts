import { describe, expect, it } from 'vitest';
import { PULL_TRIGGER, pullStage } from '../../src/components/shell/PullToRefresh';

describe('pullStage', () => {
  it('is idle with no pull', () => expect(pullStage(0, false)).toBe('idle'));
  it('asks to keep pulling below the trigger', () => expect(pullStage(PULL_TRIGGER - 1, false)).toBe('pull'));
  it('asks to let go at the trigger', () => expect(pullStage(PULL_TRIGGER, false)).toBe('release'));
  it('shows refreshing whatever the pull', () => expect(pullStage(0, true)).toBe('busy'));
});
