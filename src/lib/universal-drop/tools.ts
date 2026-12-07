import { searchableTools, getFamilyTools } from '$lib/registry/index';
import type { FileKind } from './detect';

interface FileTool {
	path: string;
	handoff: boolean;
}

const hash: FileTool = { path: '/dev/hash', handoff: true };
const textTools: FileTool[] = [
	{ path: '/text/find-replace', handoff: true },
	{ path: '/text/word-count', handoff: true }
];

const suggestions: Record<FileKind, FileTool[]> = {
	image: [
		{ path: '/photo/compress', handoff: true },
		{ path: '/convert', handoff: true },
		{ path: '/photo/crop', handoff: true },
		{ path: '/photo/exif', handoff: true },
		{ path: '/photo/filters', handoff: true },
		{ path: '/photo/favicon', handoff: true },
		{ path: '/pdf/images-to-pdf', handoff: true },
		// Selecting a file in the remover starts its model download.
		{ path: '/photo/rm-bg', handoff: false }
	],
	pdf: getFamilyTools('pdf')
		.filter(({ path }) => path !== '/pdf/images-to-pdf' && path !== '/pdf/word-to-pdf')
		.map(({ path }) => ({ path, handoff: true })),
	csv: [...textTools, hash],
	json: [{ path: '/dev/json', handoff: true }, ...textTools, hash],
	zip: [hash],
	text: [...textTools, { path: '/text/summarize', handoff: true }, hash],
	audio: [
		{ path: '/audio/transcribe', handoff: true },
		{ path: '/media/trim-audio', handoff: false },
		{ path: '/media/compress-audio', handoff: false },
		...getFamilyTools('audio')
			.filter(({ path }) => path !== '/audio/record' && path !== '/audio/transcribe')
			.map(({ path }) => ({ path, handoff: false }))
	],
	video: [
		...getFamilyTools('media')
			.filter(({ path }) => path !== '/media/trim-audio' && path !== '/media/compress-audio')
			.map(({ path }) => ({ path, handoff: false })),
		{ path: '/audio/transcribe', handoff: true }
	],
	svg: [
		{ path: '/photo/svg-optimize', handoff: true },
		{ path: '/convert/svg-to-png', handoff: true }
	],
	font: [hash],
	pptx: getFamilyTools('pptx').map(({ path }) => ({ path, handoff: true })),
	unknown: [hash]
};

const preferredPdf = ['/pdf/compress', '/pdf/edit', '/pdf/merge'];
suggestions.pdf = [
	...preferredPdf.map((path) => ({ path, handoff: true })),
	...suggestions.pdf.filter(({ path }) => !preferredPdf.includes(path))
];

export function matchingTools(kind: FileKind) {
	return suggestions[kind].flatMap(({ path, handoff }) => {
		const tool = searchableTools.find((entry) => entry.path === path);
		return tool ? [{ ...tool, handoff }] : [];
	});
}
