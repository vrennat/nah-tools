export const fileKindLabels = {
	image: 'Image',
	pdf: 'PDF',
	csv: 'CSV',
	json: 'JSON',
	zip: 'ZIP archive',
	text: 'Text',
	audio: 'Audio',
	video: 'Video',
	svg: 'SVG',
	font: 'Font',
	pptx: 'PowerPoint',
	unknown: 'Unknown file type'
} as const;

export type FileKind = keyof typeof fileKindLabels;

interface DetectedFile {
	kind: FileKind;
	mime?: string;
	extensions?: string[];
}

const SAMPLE_SIZE = 16 * 1024;
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const decoder = new TextDecoder();

const formats = {
	pdf: format('pdf', 'application/pdf', 'pdf'),
	zip: format('zip', 'application/zip', 'zip'),
	pptx: format('pptx', PPTX, 'pptx'),
	png: format('image', 'image/png', 'png'),
	jpeg: format('image', 'image/jpeg', 'jpg', 'jpeg', 'jpe'),
	gif: format('image', 'image/gif', 'gif'),
	webp: format('image', 'image/webp', 'webp'),
	bmp: format('image', 'image/bmp', 'bmp'),
	tiff: format('image', 'image/tiff', 'tiff', 'tif'),
	ico: format('image', 'image/x-icon', 'ico'),
	jxl: format('image', 'image/jxl', 'jxl'),
	heic: format('image', 'image/heic', 'heic', 'heif'),
	avif: format('image', 'image/avif', 'avif'),
	svg: format('svg', 'image/svg+xml', 'svg'),
	csv: format('csv', 'text/csv', 'csv'),
	json: format('json', 'application/json', 'json'),
	wav: format('audio', 'audio/wav', 'wav'),
	mp3: format('audio', 'audio/mpeg', 'mp3'),
	flac: format('audio', 'audio/flac', 'flac'),
	aiff: format('audio', 'audio/aiff', 'aiff', 'aif'),
	m4a: format('audio', 'audio/mp4', 'm4a', 'm4b'),
	ogg: format('audio', 'audio/ogg', 'ogg', 'oga', 'opus'),
	mp4: format('video', 'video/mp4', 'mp4', 'm4v'),
	mov: format('video', 'video/quicktime', 'mov'),
	avi: format('video', 'video/x-msvideo', 'avi'),
	webm: format('video', 'video/webm', 'webm'),
	mkv: format('video', 'video/x-matroska', 'mkv'),
	ogv: format('video', 'video/ogg', 'ogv'),
	woff: format('font', 'font/woff', 'woff'),
	woff2: format('font', 'font/woff2', 'woff2'),
	ttf: format('font', 'font/ttf', 'ttf'),
	otf: format('font', 'font/otf', 'otf'),
	ttc: format('font', 'font/collection', 'ttc', 'otc')
};

function format(kind: FileKind, mime: string, ...extensions: string[]): DetectedFile {
	return { kind, mime, extensions };
}

function extension(name: string) {
	return /\.([^.]+)$/.exec(name)?.[1].toLowerCase();
}

function fromMetadata(file: File): DetectedFile | undefined {
	const mime = file.type.toLowerCase().split(';', 1)[0];
	const ext = extension(file.name);
	const byExtension = Object.values(formats).find((entry) => ext && entry.extensions?.includes(ext));
	const byMime = Object.values(formats).find((entry) => entry.mime === mime);
	if (byMime) return byMime;
	if (mime.endsWith('+json')) return formats.json;
	if (mime === 'application/x-zip-compressed') return formats.zip;
	if (mime === 'application/csv' || mime === 'text/x-csv') return formats.csv;
	if (mime.startsWith('font/') || mime.startsWith('application/x-font-')) return { kind: 'font' };
	for (const kind of ['image', 'video', 'audio'] as const) {
		if (mime.startsWith(kind + '/')) return byExtension?.kind === kind ? byExtension : { kind };
	}
	return byExtension ?? (mime.startsWith('text/') || /^(txt|md|log|tsv|rtf|xml|yml|yaml)$/.test(ext ?? '')
		? { kind: 'text' }
		: undefined);
}

function starts(bytes: Uint8Array, signature: string | number[], offset = 0): boolean {
	if (typeof signature === 'string') {
		return signature.length + offset <= bytes.length && Array.from(signature).every(
			(char, index) => bytes[offset + index] === char.charCodeAt(0)
		);
	}
	return signature.every((byte, index) => bytes[offset + index] === byte);
}

/** Read archive names only, with bounded reads and no decompression. */
async function detectZip(file: File): Promise<DetectedFile> {
	const tail = new DataView(await file.slice(Math.max(0, file.size - 65_557)).arrayBuffer());
	for (let end = tail.byteLength - 22; end >= 0; end--) {
		if (tail.getUint32(end, true) !== 0x06054b50 ||
			end + 22 + tail.getUint16(end + 20, true) !== tail.byteLength) continue;

		const size = tail.getUint32(end + 12, true);
		const offset = tail.getUint32(end + 16, true);
		const directoryEnd = file.size - tail.byteLength + end;
		if (size > 1024 * 1024 || offset + size > directoryEnd) return formats.zip;

		const directory = new DataView(await file.slice(offset, offset + size).arrayBuffer());
		let hasPresentation = false;
		let hasContentTypes = false;
		for (let position = 0; position + 46 <= directory.byteLength;) {
			if (directory.getUint32(position, true) !== 0x02014b50) break;
			const nameLength = directory.getUint16(position + 28, true);
			const nameOffset = position + 46;
			if (nameOffset + nameLength > directory.byteLength) break;
			const name = decoder.decode(new Uint8Array(directory.buffer, nameOffset, nameLength));
			hasPresentation ||= name === 'ppt/presentation.xml';
			hasContentTypes ||= name === '[Content_Types].xml';
			if (hasPresentation && hasContentTypes) return formats.pptx;
			position = nameOffset + nameLength + directory.getUint16(position + 30, true)
				+ directory.getUint16(position + 32, true);
		}
		break;
	}
	return formats.zip;
}

function binaryFormat(bytes: Uint8Array, metadata?: DetectedFile): DetectedFile | undefined {
	const has = (signature: string | number[], offset?: number) => starts(bytes, signature, offset);
	if (has('%PDF-')) return formats.pdf;
	if (has([137, 80, 78, 71, 13, 10, 26, 10])) return formats.png;
	if (has([255, 216, 255])) return formats.jpeg;
	if (has('GIF87a') || has('GIF89a')) return formats.gif;
	if (has('BM') && bytes.length >= 14 && has([0, 0, 0, 0], 6)) return formats.bmp;
	if (has([73, 73, 42, 0]) || has([77, 77, 0, 42])) return formats.tiff;
	if (has([0, 0, 1, 0])) return formats.ico;
	if (has([255, 10]) || has([0, 0, 0, 12, 74, 88, 76, 32, 13, 10, 135, 10])) return formats.jxl;
	if (has('wOFF')) return formats.woff;
	if (has('wOF2')) return formats.woff2;
	if (has('OTTO')) return formats.otf;
	if (has('ttcf')) return formats.ttc;
	if (has([0, 1, 0, 0]) || has('true')) {
		// A bare JSON "true" or a text file starting with it is not a TrueType header.
		if (bytes.length >= 12 && (bytes[4] !== 0 || bytes[5] !== 0) && bytes[4] < 8) return formats.ttf;
	}
	if (has('RIFF')) {
		if (has('WEBP', 8)) return formats.webp;
		if (has('WAVE', 8)) return formats.wav;
		if (has('AVI ', 8)) return formats.avi;
	}
	if (has('fLaC')) return formats.flac;
	if (has('FORM') && (has('AIFF', 8) || has('AIFC', 8))) return formats.aiff;
	if (has('ID3') || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0 &&
		(bytes[1] & 0x18) !== 0x08 && (bytes[1] & 0x06) === 0x02 &&
		(bytes[2] & 0xf0) !== 0xf0 && (bytes[2] & 0x0c) !== 0x0c)) return formats.mp3;
	if (has('OggS')) {
		const packet = 27 + (bytes[26] ?? 0);
		if (has([0x80], packet) && has('theora', packet + 1)) return formats.ogv;
		return metadata?.mime === 'video/ogg' ? formats.ogv : formats.ogg;
	}
	if (has([0x1a, 0x45, 0xdf, 0xa3])) {
		if (metadata?.kind === 'audio') return metadata;
		return decoder.decode(bytes.subarray(0, 64)).includes('webm') ? formats.webm : formats.mkv;
	}
	if (has('ftyp', 4)) {
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const brands = [decoder.decode(bytes.subarray(8, 12))];
		const boxEnd = Math.min(view.getUint32(0), bytes.length, 128);
		for (let offset = 16; offset + 4 <= boxEnd; offset += 4) {
			brands.push(decoder.decode(bytes.subarray(offset, offset + 4)));
		}
		if (brands.some((brand) => ['avif', 'avis'].includes(brand))) return formats.avif;
		if (brands.some((brand) => ['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand))) return formats.heic;
		if (brands.includes('M4A ') || brands.includes('M4B ')) return formats.m4a;
		if (brands.includes('qt  ')) return formats.mov;
		if (metadata?.kind === 'audio' || metadata?.kind === 'video') return metadata;
		return formats.mp4;
	}
}

function textEncoding(bytes: Uint8Array) {
	if (starts(bytes, [0xff, 0xfe])) return 'utf-16le';
	if (starts(bytes, [0xfe, 0xff])) return 'utf-16be';
	return 'utf-8';
}

export async function readTextFile(file: File): Promise<string> {
	const bytes = new Uint8Array(await file.arrayBuffer());
	return new TextDecoder(textEncoding(bytes)).decode(bytes);
}

function decodeSample(bytes: Uint8Array, truncated: boolean) {
	try {
		const text = new TextDecoder(textEncoding(bytes), { fatal: true }).decode(bytes, { stream: truncated });
		return /[\x00-\x08\x0e-\x1f]/.test(text) ? '' : text.trimStart();
	} catch {
		return '';
	}
}

function looksLikeCsv(text: string, truncated: boolean): boolean {
	const widths: number[] = [];
	let columns = 1;
	let quoted = false;
	let rowStart = 0;
	for (let i = 0; i < text.length && widths.length < 8; i++) {
		const char = text[i];
		if (char === '"' && (quoted || i === rowStart || text[i - 1] === ',')) {
			if (quoted && text[i + 1] === '"') i++;
			else quoted = !quoted;
		} else if (!quoted && char === ',') {
			columns++;
		} else if (!quoted && (char === '\r' || char === '\n')) {
			if (text.slice(rowStart, i).trim()) widths.push(columns);
			if (char === '\r' && text[i + 1] === '\n') i++;
			rowStart = i + 1;
			columns = 1;
		}
	}
	if (!truncated && !quoted && widths.length < 8 && text.slice(rowStart).trim()) widths.push(columns);
	return widths.length >= 2 && widths[0] > 1 && widths.every((width) => width === widths[0]);
}

export async function detectFile(file: File): Promise<DetectedFile> {
	const metadata = fromMetadata(file);
	const bytes = new Uint8Array(await file.slice(0, SAMPLE_SIZE).arrayBuffer());
	if ([[80, 75, 3, 4], [80, 75, 5, 6], [80, 75, 7, 8]].some((signature) => starts(bytes, signature))) {
		return detectZip(file);
	}
	const binary = binaryFormat(bytes, metadata);
	if (binary) return binary;

	const truncated = file.size > bytes.length;
	const sample = decodeSample(bytes, truncated);
	const root = sample.replace(/^(?:<\?[\s\S]*?\?>\s*|<!--[\s\S]*?-->\s*|<!DOCTYPE\s+svg[^>]*>\s*)*/i, '');
	if (/^<svg(?:\s|\/?>)/i.test(root)) return formats.svg;
	if (!truncated && (sample.startsWith('{') || sample.startsWith('['))) {
		try {
			JSON.parse(sample);
			return formats.json;
		} catch {
			// A malformed JSON file can still be identified by metadata.
		}
	}
	if (looksLikeCsv(sample, truncated)) return formats.csv;
	return metadata ?? { kind: sample ? 'text' : 'unknown' };
}

/** Give existing extension- and MIME-based tools compatible metadata without reading the contents again. */
export function fileForTool(file: File, detected: DetectedFile): File {
	const { mime = file.type, extensions } = detected;
	const name = extensions && !extensions.includes(extension(file.name) ?? '')
		? file.name + '.' + extensions[0]
		: file.name;
	return name === file.name && mime === file.type
		? file
		: new File([file], name, { type: mime, lastModified: file.lastModified });
}
