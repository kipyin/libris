# Libris

English | [简体中文](README.zh-CN.md)

Libris is a local, offline 3D PDF bookshelf and reader for macOS (Apple Silicon / Intel) and Windows (x64 / ARM64). It wraps [Folio](https://github.com/proclus381/folio)'s bookshelf and PDF.js reader in [MyGo](https://github.com/egoist/mygo). It supports PDF only (no EPUB), has no cross-device sync, and has no Linux builds.

![Libris 3D bookshelf in daylight](https://github.com/user-attachments/assets/7a41fdc3-706b-4ea8-bec3-61a9cc96161f)

## Features and Contracts

- **3D bookshelf and room lighting**: Importing PDFs generates 3D spines and covers. Switch room lighting, wall themes, and `Dark pages` under `Light and room`. PDFs stream on demand over HTTP Range requests instead of loading entire large files into memory.

![Libris night bookshelf with dark walls and oil lamp](https://github.com/user-attachments/assets/2260ae19-56a5-4a41-b32f-6d7cfc8e0ab0)

- **Reading and annotation tools**: Two-page spread view with pen, pencil, highlighter, eraser, `Reading glass`, `Bookmark`, and full-text `Search`.

![Libris two-page spread with annotations](https://github.com/user-attachments/assets/0079287c-d4f2-46bd-90c2-0d989e7f7089)

- **Storage and backup contract**: Native import leaves PDFs at their original paths on disk and does **not** copy them into a separate library (moving or deleting the original file breaks opening it). Importing is not a backup. To back up your whole library, export a ZIP archive (PDFs, covers, and annotations) from `Settings`, and restore it on another machine or after reinstalling.
- **Annotated PDF export**: Exporting writes an incremental update to a new file, leaving the original PDF and its contents untouched.
- **Auto-updates**: Downloads and verifies signed updates from GitHub Releases.

## Download and Install

Download the installer for your platform from [GitHub Releases (latest)](https://github.com/kipyin/libris/releases/latest) (first public release: `v2026.12.0`):

| Platform | Installer | Notes |
| --- | --- | --- |
| macOS (Apple Silicon / Intel) | Universal `.dmg` | Requires macOS 13.0 or later; signed and notarized |
| Windows (x64 / ARM64) | `.exe` installer | Unsigned in the initial release; Windows SmartScreen may warn on install |

## Common Tasks

### Daily Usage

- **Add books**: Click `Add PDFs` in the top-right corner to pick one or more PDFs, or choose `A folder, as a shelf` to import a folder.
- **Browse and read**: Click a spine on the shelf or use the arrow keys to pick and open a book. While reading, turn pages, annotate, search full text, or export an annotated PDF.
- **Back up and restore**: Export a full-library ZIP backup in `Settings`. After reinstalling or switching machines, import that ZIP from the same menu to restore your shelves, covers, and annotations.

### Keyboard Shortcuts

- **Bookshelf**: `←` / `→` to select a book, `Enter` or `Space` to open, `D` for `About this book`, `I` for `All books`, `⌘O` / `Ctrl+O` to import PDFs.
- **Reader**: `→` / `PageDown` to turn pages, `M` to toggle `Reading glass`, `B` to add or remove a `Bookmark`, `E` to switch to the eraser.

### Working with an AI Assistant

If you use an AI assistant to run or verify the project locally, you can send prompts like:

- **Start dev mode**: "Install dependencies and start Libris in dev mode, then confirm the app window opens."
- **Run all tests**: "Run both the Go and frontend tests for Libris, and tell me how many passed and whether anything failed."

## Local Development and Testing

Prerequisites: Go 1.27+, Bun.

```bash
bun install      # Install dependencies such as mygo-cli
bun run dev      # Start local dev mode (runs mygo dev)
bun run build    # Build locally (runs mygo build)
go test ./...    # Run Go backend and export tests
bun test         # Run frontend and bridge tests (4 test files, 34 tests)
```

Note: `mygo.config.ts` includes release signing and notarization settings, so running `bun run build` locally will not sign the app automatically. Do not run `scripts/bootstrap-libris.sh` as a normal setup step—it re-clones the upstream repository and overwrites `frontend/app/`.

## Further Reading and Credits

- Release notes: [CHANGELOG.md](CHANGELOG.md)
- PDF streaming and export bridge: [frontend/bridge/README.md](frontend/bridge/README.md)
- App and updater config: [mygo.config.ts](mygo.config.ts)
- Release workflow: [.github/workflows/release.yml](.github/workflows/release.yml)

Libris builds its bookshelf and reader frontend on [proclus381/folio](https://github.com/proclus381/folio) and its desktop shell on [MyGo](https://github.com/egoist/mygo).