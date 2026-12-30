# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What is this

nah.tools — free, open-source browser tools that replace predatory SaaS. Tool families: QR code generator (static), PDF tools (merge, split, compress, rotate, watermark, OCR, fill/sign, PDF/A, and more), PowerPoint tools, photo tools (compress, filters, background removal, EXIF, favicon, SVG optimize), image format converter (HEIC/WebP/AVIF/SVG/etc.), video tools (trim, compress, GIF, extract audio via FFmpeg.wasm), audio tools (convert, merge, normalize, speed, pitch, fade, reverse, silence removal, recorder, on-device Whisper transcription), developer tools (~16: JSON, Base64, JWT, URL encoder, hash, UUID, regex, cron, timestamp, color converter, diff, password, markdown, lorem ipsum, case converter, QR reader), text tools (word counter, find & replace, summarizer), legal document generator, resume builder with ATS analysis, invoice generator, data broker removal, email signature generator. Most tools run entirely client-side.

## Commands

```bash
bun install              # install deps
bun run dev              # dev server (Vite)
bun run build            # production build (SvelteKit + Cloudflare adapter)
bun run check            # svelte-check (type checking)
bun run deploy           # build + wrangler deploy (main site to nah.tools)
bun run deploy:redirect  # deploy redirect worker (go.nah.tools)
```

## Architecture

### Two Cloudflare Workers

1. **Main site** (`nah.tools/*`) — SvelteKit app, entry point in `worker.ts`, config in root `wrangler.jsonc`
2. **Redirect worker** (`go.nah.tools/*`) — serves existing short links and dynamic QR codes from `redirect-worker/`. It checks KV, then reads `redirects` in D1 (`nah-tools-db`). Codes take precedence over aliases. Canonical records are cached for one hour. No click logging or database writes.

The main site has no database binding. `src/lib/server/retired.ts` returns HTTP 410 for retired pages and APIs.

### QR code generation (client-side only)

All in `src/lib/qr/` — must be dynamically imported (uses canvas/DOM, no SSR):
- `types.ts` — shared type definitions
- `encoder.ts` — converts structured data into QR-compatible strings
- `generator.ts` — wraps `qr-code-styling` for rendering
- `exporter.ts` — PNG, SVG, PDF (jsPDF), batch ZIP (JSZip)

### PPTX processing (client-side only)

All in `src/lib/pptx/` — client-side PPTX manipulation via JSZip + DOMParser:
- `types.ts` — shared type definitions (SlideRange, WatermarkConfig, PptxMetadata, etc.)
- `processor.ts` — all processing functions (merge, split, compress, extract, watermark, etc.)
- `exporter.ts` — download helpers (downloadPPTX, downloadAsZip)

PPTX files are ZIP archives of XML (ECMA-376 Open XML). The processor opens them with JSZip, parses/modifies XML with DOMParser/XMLSerializer, and re-zips. No new dependencies — uses JSZip (already installed).

### Email signature generation (client-side only)

All in `src/lib/signature/`:
- `types.ts` — SignatureData, TemplateId, SocialLink, SocialPlatform
- `templates.ts` — 5 HTML table generators (professional, minimal, creative, corporate, compact)
- `renderer.ts` — dispatches data + template -> HTML string, XSS-safe escaping, social icon SVG data URIs
- `exporter.ts` — copyHtml (clipboard text), copyRichText (ClipboardItem text/html for paste-into-Gmail), downloadHtm

All signature HTML uses `<table>` layout with inline styles only — no CSS classes, no `<div>`, no `<style>` blocks. This is required for email client compatibility (Gmail, Outlook, Apple Mail). Fonts are limited to web-safe stacks. Social icons and photos are embedded as base64 data URIs.

### Image format conversion (client-side only)

Extends the existing compression worker at `src/lib/compress/worker.ts` with a `convert()` function. All in `src/lib/convert/`:
- `types.ts` — ConversionPair, ConversionResult
- `pairs.ts` — registry of 17 conversion pairs with metadata (slug, accept types, SEO text, codec mapping)
- `client.ts` — Comlink wrapper calling the extended compress worker

Supported conversion matrix uses `@jsquash/*` codecs (JPEG, PNG, WebP, AVIF, JXL, OxiPNG), `heic2any` for HEIC/HEIF, and `createImageBitmap()` fallback for BMP/GIF/TIFF. SVG is rasterized on the main thread (`src/lib/compress/svg-raster.ts`, img -> canvas) because `createImageBitmap()` rejects SVG inside workers. The dynamic route `/convert/[pair]` validates slugs against the pairs registry.

### Legal document generation (client-side only)

All in `src/lib/legal-gen/`:
- `types.ts` — BusinessInfo, DataCollectionConfig, ThirdPartyConfig, LegalGenInput
- `templates/` — conditional section generators per document type (privacy-policy, terms-of-service, cookie-policy, dmca-notice)
- `templates/helpers.ts` — shared utilities (date formatting, third-party service descriptions)
- `renderer.ts` — minimal markdown-to-HTML converter (~60 LOC, handles headings/lists/bold/italic/links)
- `exporter.ts` — copyText, downloadMarkdown, downloadHtml, downloadPdf (via pdfmake)

Templates are collections of conditional sections, not monolithic strings. Jurisdiction-specific sections (GDPR, CCPA, COPPA, UK) are included based on the selected jurisdiction. Third-party service sections auto-populate when toggled (Google Analytics, Stripe, Mailchimp, etc.).

### Video/audio processing (client-side only, FFmpeg.wasm)

All in `src/lib/media/`:
- `types.ts` — TrimConfig, VideoCompressConfig, AudioCompressConfig, GifConfig, ProcessingProgress, MediaResult
- `ffmpeg-loader.ts` — singleton FFmpeg.wasm loader with progress reporting
- `presets.ts` — video compression presets (email/social/web), audio bitrate options
- `processor.ts` — 6 processor functions (compressVideo, trimVideo, trimAudio, compressAudio, videoToGif, extractAudio)

Uses `@ffmpeg/ffmpeg` + `@ffmpeg/util`. The WASM binary (~25MB) loads from CDN on first use, cached by browser afterward. FFmpeg.wasm runs its own internal Web Worker — no double-worker wrapping needed. Progress is reported via FFmpeg's `on('progress')` callback. Each processor function registers and deregisters its own progress listener to avoid accumulation bugs.

### Audio tools (client-side only, FFmpeg.wasm)

Unified audio pipeline in `src/lib/transcribe/` (Whisper) + `src/lib/media/` (FFmpeg):
- `src/lib/transcribe/` — on-device Whisper transcription: `types.ts`, `models.ts`, `formats.ts`, `worker.ts` (Comlink), `client.ts`, `export-pdf.ts`
- `/audio/*` routes use FFmpeg.wasm (via `$media` processor) for convert, merge, normalize, speed, pitch, volume, fade, reverse, silence-remove, record

Transcription runs entirely in-browser via WebAssembly; no audio is uploaded. Outputs text, SRT, VTT, and PDF notes.

### MCP server (Model Context Protocol)

Modular MCP server in `src/lib/server/mcp/` exposes 30+ tools to AI agents via streamable HTTP at `/mcp`:
- `index.ts` — server factory, registers all tool modules
- `pdf.ts` — 14 PDF tools (merge, split, rotate, reorder, remove pages, watermark, page numbers, protect, unlock, flatten, crop, compress, set metadata, get info) via `@cantoo/pdf-lib`
- `pptx.ts` — 9 PPTX tools (merge, split, compress, extract text, remove notes, remove animations, watermark, set metadata, get info) via JSZip + DOMParser
- `qr.ts` — QR encoding for all 7 content types (URL, WiFi, vCard, email, phone, SMS, text)
- `invoice.ts` — invoice calculation (line items, multi-tax, compound tax, discounts)
- `removal.ts` — 6 data broker removal tools + resources + prompts

The `/mcp` route has both `+page.svelte` (landing page for browsers) and `+server.ts` (MCP protocol handler for agents). SvelteKit routes browser GETs to the page and JSON/SSE requests to the server.

File-based tools (PDF, PPTX) accept/return base64-encoded data. The server is stateless — no sessions, no storage, no auth required.

### Tool registry

`src/lib/registry/` is the single source of truth for every tool and family. It drives the sitemap, homepage tool grid, hub pages, header nav, and ToolShell related-tools. **Adding a new tool requires a registry entry** — omitting it means the tool won't appear in the sitemap or any nav surface.

- `index.ts` — exports `allFamilies`, `allTools`, `getTool`, `getFamily`, `getFamilyTools`, `getRelated`
- `types.ts` — `ToolEntry`, `ToolFamily`, `FamilyId`
- `families/` — one file per family (pdf, pptx, photo, media, audio, qr, legal-gen, standalone); dev/text/convert derive from their own local registries via adapters in `index.ts`

### ToolShell pattern

`src/lib/components/ToolShell.svelte` is the standard wrapper for every tool page. It provides breadcrumbs, `FAQPage` schema, `SoftwareApplication` schema, OG tags, and a related-tools grid. New tool pages should use it rather than hand-rolling these concerns.

### Prerendering

All routes prerender by default via `export const prerender = true` in `src/routes/+layout.ts`. Dynamic routes such as the MCP endpoint opt out locally with `export const prerender = false`.

### API routes

- `GET /sitemap.xml` — generated sitemap
- `GET|POST|DELETE /mcp` — MCP protocol endpoint (streamable HTTP)

### Pages

- `/` — tool picker landing page (links to all tools)
- `/mcp` — MCP server landing page (setup docs, tool listing, capabilities)
- `/qr` — QR code generator (all 7 types, live preview, style customization, download, batch)
- `/qr/wifi`, `/qr/vcard`, `/qr/email`, `/qr/phone`, `/qr/sms` — SEO/GEO landing pages with FAQPage schema
- `/pdf` — PDF tool hub; tools: merge, split, compress, rotate, reorder, remove-pages, watermark, page-numbers, protect, unlock, flatten, crop, edit, fill-sign, extract-images, images-to-pdf, pdf-to-images, pdf-to-svg, pdf-to-csv, word-to-pdf, ocr, redact, pdfa, compare
- `/pptx` — PowerPoint tool hub; tools: merge, split, compress, extract-images, extract-text, remove-notes, watermark, remove-animations, slide-numbers, metadata
- `/photo` — photo tool hub; tools: compress, crop, filters, rm-bg, exif, favicon, svg-optimize
- `/convert` — image format converter hub; `/convert/[pair]` — individual conversion (e.g., `/convert/heic-to-jpg`)
- `/media` — video tool hub; tools: compress-video, trim-video, trim-audio, compress-audio, video-to-gif, extract-audio
- `/audio` — audio tool hub; tools: convert, merge, normalize, speed, pitch, volume, fade, reverse, silence-remove, record, transcribe
- `/dev` — developer tool hub; tools (16): json, base64, jwt, url, hash, uuid, regex, cron, timestamp, color, diff, password, markdown, lorem, case, qr-reader
- `/text` — text tool hub; tools: word-count, find-replace, summarize
- `/legal-gen` — policy generator hub; tools: privacy-policy, terms-of-service, cookie-policy, dmca-notice
- `/resume` — resume builder (ATS-optimized, PDF + DOCX export)
- `/invoice` — invoice generator (multi-currency, tax, PDF export)
- `/signature` — email signature generator (5 templates, live preview, copy/download)
- `/remove` — data broker removal guide; `/remove/agent` — redirects to `/mcp` (301)
- `/why` — expose article about predatory SaaS; `/why/[tool]` — per-family landing pages
- `/compare` — competitor comparison table
- `/trust` — trust and privacy page
- `/privacy`, `/terms` — legal pages

### Path aliases

Defined in `svelte.config.js`: `$components`, `$photo`, `$compress`, `$filters`, `$qr`, `$pdf`, `$pptx`, `$remove`, `$resume`, `$invoice`, `$signature`, `$convert`, `$media`, `$legalgen`, `$dev`, `$text`, `$server`, `$transcribe`, `$utils`

### Schema.org / SEO

- `WebSite` schema in root layout
- `SoftwareApplication` and `FAQPage` schema injected per-tool by `ToolShell.svelte`; standalone pages that don't use ToolShell handle their own schema
- Sitemap generated from the tool registry at `/sitemap.xml`, referenced in `robots.txt`

### Deployment

Manual via `bun run deploy` (main site) and `bun run deploy:redirect` (redirect worker). No CI/CD pipeline — deploy locally with Wrangler.

### Docs

Planning docs live in `docs/` — product spec, marketing strategy, engineering plan, legal, naming, expose outline, launch checklist, competitive positioning.

## Design Context

See [`docs/design.md`](docs/design.md) — users, brand personality, aesthetic direction, color system, design principles.
