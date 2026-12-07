import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { detectFile, fileForTool, readTextFile, type FileKind } from './detect';

function fixture(content: string | number[], name = 'sample.bin', type = '') {
	return new File([typeof content === 'string' ? content : Uint8Array.from(content)], name, { type });
}

describe('detectFile', () => {
	it.each([
		['image', [137, 80, 78, 71, 13, 10, 26, 10]],
		['pdf', '%PDF-1.7\n'],
		['csv', 'a,b\n"one, two",3\n'],
		['json', '\uFEFF {"hello": ["world"]}'],
		['zip', [80, 75, 5, 6, ...Array(18).fill(0)]],
		['text', 'A short note with café and こんにちは.'],
		['audio', 'RIFF\u0024\0\0\0WAVEfmt '],
		['video', '\0\0\0\u0018ftypisom\0\0\0\0isommp42'],
		['svg', '\uFEFF<?xml version="1.0"?>\n<!-- example -->\n<svg xmlns="http://www.w3.org/2000/svg"/>'],
		['font', [119, 79, 70, 50, 0, 1, 0, 0]]
	] satisfies [FileKind, string | number[]][])('recognizes %s from fixture bytes', async (kind, content) => {
		expect((await detectFile(fixture(content))).kind).toBe(kind);
	});

	it('recognizes an extensionless PPTX from ZIP directory entries', async () => {
		const zip = new JSZip();
		zip.file('[Content_Types].xml', '<Types />');
		zip.file('ppt/presentation.xml', '<presentation />');
		const bytes = await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' });
		const file = new File([bytes], 'archive', { type: 'application/zip' });
		expect((await detectFile(file)).kind).toBe('pptx');
	});

	it('keeps an ordinary ZIP with PPTX metadata classified as ZIP', async () => {
		const zip = new JSZip();
		zip.file('notes.txt', 'ppt/presentation.xml and [Content_Types].xml are mentioned here');
		const bytes = await zip.generateAsync({ type: 'arraybuffer' });
		expect((await detectFile(new File([bytes], 'archive.pptx'))).kind).toBe('zip');
	});

	it('prefers signatures over conflicting MIME and extension', async () => {
		const file = fixture('%PDF-1.7', 'archive.png', 'image/png');
		const detected = await detectFile(file);
		const handedOff = fileForTool(file, detected);
		expect(detected.kind).toBe('pdf');
		expect(handedOff.name).toBe('archive.png.pdf');
		expect(handedOff.type).toBe('application/pdf');
		expect(await handedOff.text()).toBe(await file.text());
	});

	it('falls back to specific MIME and then extension', async () => {
		expect((await detectFile(fixture('', 'sample', 'application/json'))).kind).toBe('json');
		expect((await detectFile(fixture('a single field', 'INPUT.CSV', 'text/plain'))).kind).toBe('csv');
		expect((await detectFile(fixture('{broken', 'INPUT.JSON'))).kind).toBe('json');
		expect((await detectFile(fixture('', 'movie.MKV', 'application/octet-stream'))).kind).toBe('video');
	});

	it('recognizes a UTF-16 CSV with a quoted newline', async () => {
		const text = 'a,b\r\n"two\nlines",3\r\n';
		const bytes = [0xff, 0xfe, ...Array.from(text, (char) => [char.charCodeAt(0), 0]).flat()];
		const file = fixture(bytes);
		expect((await detectFile(file)).kind).toBe('csv');
		expect(await readTextFile(file)).toBe(text);
	});

	it('leaves unrecognized binary as unknown', async () => {
		expect((await detectFile(fixture([0, 255, 128, 3]))).kind).toBe('unknown');
	});
});
