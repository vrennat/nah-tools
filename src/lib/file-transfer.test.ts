import { goto } from '$app/navigation';
import { describe, expect, it, vi } from 'vitest';
import { consumePendingFile, openToolWithFile } from './file-transfer';

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

describe('file handoff', () => {
	it('passes the original File to only the matching route and only once', async () => {
		const file = new File(['local contents'], 'test.txt');
		vi.mocked(goto).mockImplementationOnce(async () => {
			expect(consumePendingFile('/dev/hash')).toBeUndefined();
			expect(consumePendingFile('/text/find-replace')?.file).toBe(file);
			expect(consumePendingFile('/text/find-replace')).toBeUndefined();
		});

		await openToolWithFile('/text/find-replace', file);
		expect(goto).toHaveBeenLastCalledWith('/text/find-replace');
	});

	it('clears an unclaimed file if navigation finishes or fails', async () => {
		const file = new File(['local contents'], 'test.txt');
		vi.mocked(goto).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('failed'));

		await openToolWithFile('/dev/hash', file);
		expect(consumePendingFile('/dev/hash')).toBeUndefined();

		await expect(openToolWithFile('/dev/hash', file)).rejects.toThrow('failed');
		expect(consumePendingFile('/dev/hash')).toBeUndefined();
	});
});
