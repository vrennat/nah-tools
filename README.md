# nah — Free, Open-Source Browser Tools

**Free tools that respect your privacy. No signup. No tracking. No catch.**

nah ([nah.tools](https://nah.tools)) is a collection of free, open-source utilities that run in your browser. QR codes, PDF tools, image editing, resume building — all client-side, all free, forever.

## Tools

**QR Code Generator** — Static codes for URLs, WiFi, vCards, email, phone, SMS, and plain text. Visual customization (colors, gradients, dot styles, corner styles, logo embedding), high-res exports (PNG, SVG, PDF), and batch generation via CSV.

**PDF Tools** — Merge, split, compress, rotate, reorder, remove pages, add page numbers, add watermarks, convert to/from images. All processing happens in your browser.

**Photo Tools** — Compress images, apply filters, remove backgrounds. No uploads to external servers.

**Resume Builder** — Build resumes with ATS analysis and job matching.

**Data Broker Removal** — Find and request removal of your personal data from data brokers.

## Why This Exists

The utility tool industry charges subscription fees for things that take milliseconds of free computation. QR Code Generator Pro has 9,199 Trustpilot reviews averaging 1.5/5 stars — nearly all complaining about the same bait-and-switch: create a "free" code, then get charged to keep it working. [Read the full story.](https://nah.tools/why)

## Privacy by Architecture

Browser tools process files locally. AI clients send MCP requests to the server. Existing short links and dynamic QR codes still redirect. The redirect worker does not log clicks.

## Tech Stack

- **Framework:** SvelteKit + Svelte 5
- **Styling:** Tailwind CSS 4
- **Hosting:** Cloudflare Workers
- **Redirects:** Cloudflare D1 with a one-hour KV cache

## Development

```sh
bun install
bun run dev
```

## Contributing

Contributions welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

## License

[MIT](LICENSE) — use it however you want.

---

**[nah.tools](https://nah.tools)** — Free tools. No catch.
