# Local NAS Server

A lightweight local network file server built with **ASP.NET Core (`.NET 10`)** and a vanilla HTML/CSS/JS frontend (no Razor Pages, no frontend frameworks, no bundlers, and no third-party dependencies).

Run it on a single PC and share a `Files/` folder across your home or office LAN — any phone, tablet, or computer on the same Wi-Fi or Ethernet network can browse, upload, and download files directly from a web browser.

## Features

- **LAN file & folder transfers:** upload individual files or entire folders (preserving directory structure), download files, and download folders as uncompressed `.zip` archives.
- **File management:** create folders, rename items, delete files/folders, and preview images directly in the browser.
- **Hybrid parallel chunked uploads:**
  - Files `< 16 MB` upload in a single `PUT /api/upload` request with streaming server-side SHA-256 hashing.
  - Files `>= 16 MB` upload in parallel `4 MB × 4` chunks directly into exact file offsets via `RandomAccess.WriteAsync` with a ref-counted handle, automatic resume of missing chunks after transient disconnects, and transparent session re-initialization on `404`.
- **Background SHA-256 integrity verification:** a single reusable Web Worker (`hash-worker.js`) verifies uploads asynchronously without blocking the next transfer. Uses `crypto.subtle` for files `<= 8 MB` on secure origins and an allocation-free incremental JS SHA-256 implementation for plain HTTP LAN access and larger files, with queue backpressure (`16` files / `256 MB`) and up to `3` silent retries on mismatch.
- **Mobile & large-batch resilience:** Screen Wake Lock (best-effort), `beforeunload` warning, event-driven reconnect (`online` / `visibilitychange` + `/api/health` fallback), conflict resolution dialog (`Cancel` / `Skip existing` / `Overwrite`), scrollable `Upload activity` capped at `1000` terminal records, auto-collapsed large folders (`> 20` items), and paginated `Show more` rendering (`100` items per page) in both the queue and file explorer.
- **Light & dark themes:** toggleable UI with `localStorage` persistence and an inline pre-paint script to prevent light-theme flashes.
- **Console request logging:** colorized per-request logging (`RequestLogger`) with IPv4-mapped IPv6 normalization, automatic silencing of successful `/api/health` and `/api/stats` polls, and `499 Client Closed Request` handling for aborted uploads.
- **Resource & disk safety:** single concurrent `/api/zip` archive limit (`429`), free disk space checks with a `64 MB` margin (`507`), max `16` active chunked upload sessions (`429`), background `PeriodicTimer` session cleanup, startup cleanup of orphaned `.tmp` files, versioned `4s` stats caching invalidated on mutations, LRU-capped directory cache (`100` entries), and a `200`-file limit on `/api/verify`.

## Requirements

- **.NET 10 SDK** (to build and run from source)
- A local network (Wi-Fi or Ethernet) with inbound TCP access allowed on port **`8080`**

## Quick Start

1. Clone the `WizardOfShadows/Local-NAS-Server` repository and enter the project folder.
2. Run the server:
   ```bash
   dotnet run --project Local-NAS-Server
   ```
3. Open the address printed in the console:
   - On the host PC: `127.0.0.1:8080`
   - From another device on the LAN: `<host-lan-ip>:8080`
4. Press `Ctrl+C` in the console and confirm with `Y` to stop the server gracefully.

All uploaded files are stored inside the `Files/` folder in the working directory (ignored by git).

> **Note:** On Windows, you may need to allow port `8080` in Windows Firewall for private networks so other devices can reach the server.

## HTTP API Overview

| Method | Endpoint | Purpose |
| :--- | :--- | :--- |
| `GET` | `/api/health` | Health check used by client reconnect monitoring |
| `GET` | `/api/stats` | Storage file count and total size (4s versioned cache) |
| `GET` | `/api/listing?path=` | List folder contents and stats |
| `POST` | `/api/conflicts` | Check target paths for existing files/folders |
| `POST` | `/api/verify` | Verify SHA-256 checksums for up to `200` files |
| `PUT` | `/api/upload?path=&overwrite=` | Single-request upload for files `< 16 MB` |
| `POST` | `/api/upload/chunked/init` | Start a parallel chunked upload session |
| `PUT` | `/api/upload/chunked/{uploadId}/part?index=` | Upload a single chunk |
| `POST` | `/api/upload/chunked/{uploadId}/complete` | Finalize, hash, and publish a chunked upload |
| `DELETE` | `/api/upload/chunked/{uploadId}` | Cancel a chunked upload session and delete temp data |
| `POST` | `/api/folders` | Create a new folder |
| `POST` | `/api/rename` | Rename a file or folder |
| `DELETE` | `/api/item?path=` | Delete a file or folder |
| `GET` | `/api/download?path=` | Download a file (supports Range requests) |
| `GET` | `/api/preview?path=` | Serve image previews |
| `GET` | `/api/zip?path=` | Download a folder as a `.zip` archive (1 concurrent) |

## Project Structure

```text
Local-NAS-Server/
├── Program.cs                     # Kestrel host (:8080), API routes, middleware, RequestLogger, cleanup timer
├── Storage/
│   └── FileStorageService.cs      # File ops, streaming & chunked RandomAccess storage, stats cache, ZIP, cleanup
└── wwwroot/
    ├── index.html                 # Main UI layout and pre-paint dark-theme script
    ├── styles.css                 # Light/dark CSS variables, responsive grid, scrollable activity styles
    ├── app.js                     # Upload queue, chunk workers, reconnect/resume, verification pipeline, modals
    ├── hash-worker.js             # Reusable SHA-256 Web Worker (crypto.subtle + incremental JS fallback)
    └── explorer.js                # Directory tree, LRU cache, pagination, breadcrumbs, file/folder actions
```

## Security Scope

This server is designed for **trusted local networks only** over plain HTTP with no authentication. Do not expose port `8080` directly to the public internet.

## License

See [LICENSE.txt](LICENSE.txt).
