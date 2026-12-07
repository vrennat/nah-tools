import { afterEach, describe, expect, it, vi } from 'vitest';
import { historyKeys, readToolHistory, saveToolHistory, withRecentTool } from './history';

afterEach(() => vi.unstubAllGlobals());

describe('tool history', () => {
	it('remains usable when storage access throws', () => {
		vi.stubGlobal('localStorage', {
			getItem: () => { throw new Error('blocked'); },
			setItem: () => { throw new Error('blocked'); }
		});
		const history = withRecentTool(readToolHistory(), '/dev/hash');
		expect(() => saveToolHistory('recent', history.recent)).not.toThrow();
		expect(history).toEqual({ recent: ['/dev/hash'], favorites: [] });
	});

	it('restores only unique known paths and keeps recent in visit order', () => {
		vi.stubGlobal('localStorage', {
			getItem: (key: string) => key === historyKeys.recent
				? '["/photo","/dev/hash","/photo"]'
				: '["/removed","/pdf/merge","/pdf/merge",0]'
		});
		expect(withRecentTool(readToolHistory(), '/dev/hash')).toEqual({
			recent: ['/dev/hash', '/photo'],
			favorites: ['/pdf/merge']
		});
	});
});
