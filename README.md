<div align="center">

# ⚡ AI Dev MCP Control Plane

**Language-Agnostic, Token-Optimized, Production-Grade MCP Server for AI Coding Agents**

[![Version](https://img.shields.io/badge/version-v1.7.0-10b981?style=for-the-badge)](https://github.com/MeSoheili/ai-dev-mcp/releases)
[![Protocol](https://img.shields.io/badge/MCP-2024--11--05-3b82f6?style=for-the-badge)](https://modelcontextprotocol.io)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![Docker](https://img.shields.io/badge/Docker-Sandboxed-2496ED?style=for-the-badge&logo=docker&logoColor=white)](https://www.docker.com)
[![Tests](https://img.shields.io/badge/tests-12%2F12%20passing-brightgreen?style=for-the-badge)](./control-plane/server.test.js)
[![License](https://img.shields.io/badge/license-MIT-slate?style=for-the-badge)](#license)

<p align="center">
  <a href="#-english-documentation"><strong>🇺🇸 English</strong></a> •
  <a href="#-مستندات-فارسی"><strong>🇮🇷 فارسی</strong></a>
</p>

</div>

---

## 🇺🇸 English Documentation

**AI Dev MCP** is a lightweight, zero-bloat, **language-agnostic Model Context Protocol (MCP)** control plane engineered for **low-resource VPS environments** (runs smoothly on 2 vCPU / 4 GB RAM). It gives AI agents (Cursor, Claude Desktop, custom clients, etc.) an isolated, fast, and **token-efficient** software engineering workspace with built-in Git/GitHub management, L1/L2 caching, an encrypted credential vault, and **zero-reload wildcard preview subdomains**.

### ✨ Why This MCP Stands Out

| Feature | Typical MCP Servers | ⚡ AI Dev MCP (`v1.7.0`) |
| :--- | :--- | :--- |
| **Token Optimization** | Dumps raw logs & whole files (burns 50K+ tokens) | Deterministic compression, ANSI stripping, line deduplication, middle truncation & line-range reads (**60–90% savings**) |
| **Codebase Exploration** | Repeatedly reads full files | `get_project_map`, `search_code`, `get_file_outline`, `get_dependency_graph`, `get_diff_impact` |
| **Caching Strategy** | Re-scans disk on every request | **L1 In-Memory `Map` (LRU)** + **L2 Binary `v8.serialize` Disk Cache** (zero external DB) |
| **Live Project Previews** | Manual Nginx/Caddy edits & reloads | Built-in `domain_manage` with single-level wildcard **`preview-<name>.jkey.ir`** (Cloudflare Proxied SSL safe, zero Caddy reloads) |
| **Schema Overhead** | Bloats context with huge schemas | `inspect_tool` progressive discovery pattern |
| **Security & Isolation** | Runs directly on host shell | Ephemeral Docker sandbox (`--network=none`, RAM/CPU/PID caps), timing-safe auth, secret redaction & path traversal guards |
| **Secrets & CI/CD** | Hardcoded `.env` tokens | Dynamic **AES-256-GCM Encrypted Secret Vault** (`secret_set` / `secret_list` / `secret_delete`) scoped globally or per project |
| **Git / GitHub Workflow** | Shell scripts or unsafe full access | Built-in `git_op` with ephemeral `http.extraHeader` auth (token never written to `.git/config`) and **force-push blocked** |
| **Dependencies** | Heavy runtimes / external DBs | Minimal Express core — **all caching, rate limiting, crypto, preview serving, and log rotation use built-in Node.js APIs** |

### 🧰 Core Tools Overview (26 Tools)

<details>
<summary><strong>Click to expand full tool list</strong></summary>

#### Project & File Management
* `create_project` — Create an isolated workspace (`node`, `php`, `fullstack`) with `git init`
* `list_projects` — List all managed workspaces
* `delete_project` — Remove workspace and clear its cache
* `list_files` — List directory entries
* `read_file` — Read file content with line numbers & optional `start_line` / `end_line` (secret-redacted)
* `write_file` — Create or overwrite a file safely
* `patch_file` — Targeted search-and-replace block edit

#### Token Optimization & Code Intelligence (Language-Agnostic)
* `get_project_map` — Compact directory tree ignoring heavy folders (`node_modules`, `.git`, `vendor`, `__pycache__`, etc.)
* `search_code` — Fast secret-redacted text search across the project (capped results)
* `get_file_outline` — Line-numbered symbol outline (JS/TS, PHP, Python, Go, Rust)
* `get_dependency_graph` — Import/require/use graph powered by **L1 RAM + L2 `v8` disk cache**
* `get_diff_impact` — Blast-radius analysis for uncommitted git changes
* `inspect_tool` — Progressive tool schema discovery

#### Live Preview Domains (Zero-Reload Wildcard)
* `domain_manage` — Assign, list, get URL, or remove single-level preview subdomains (`preview-<name>.jkey.ir`) pointing to a project's build directory (e.g. `dist`) with automatic SPA fallback (`index.html`).

#### Sandbox Execution & Ops
* `exec_ephemeral` — Run commands inside isolated Docker sandbox (`--rm --network=none --memory=1g --cpus=1.5 --pids-limit=128`)
* `get_logs` — Read project execution logs
* `clear_logs` — Clear project execution logs
* `clear_cache` — Clear L1 RAM and L2 disk cache (per-project or all)
* `get_system_stats` — Server uptime, memory usage, project count, and cache stats

#### Memory & Release Automation
* `memory_read` — Read persistent project context from `.ai/context.md`
* `memory_update` — Update or append `.ai/context.md` (secret-redacted)
* `generate_release_notes` — Generate compact Markdown release notes from `git log`

#### Git/GitHub & Dynamic Encrypted Vault
* `git_op` — Safe Git operations (`status`, `diff`, `log`, `branch_list`, `checkout`, `add`, `commit`, `tag`, `remote_set`, `pull`, `push`; blocks force push)
* `secret_set` — Store AES-256-GCM encrypted credentials globally or per `project_id`
* `secret_list` — List stored credential key names (values are never returned)
* `secret_delete` — Delete stored credentials

</details>

### 🚀 Quick Start & Installation

#### 1. Clone the repository
```bash
git clone https://github.com/MeSoheili/ai-dev-mcp.git /srv/ai-dev
cd /srv/ai-dev
```

#### 2. Configure environment variables
Create a `.env` file in `/srv/ai-dev`:
```env
PORT=3000
API_TOKEN=your_strong_random_bearer_token_here
WORKSPACES_DIR=/workspaces
HOST_WORKSPACES_DIR=/srv/ai-dev/workspaces
DATA_DIR=/data
LOGS_DIR=/logs
SANDBOX_IMAGE=ai-sandbox:latest
PREVIEW_ROOT_DOMAIN=jkey.ir
PREVIEW_SUBDOMAIN_PREFIX=preview-
```

#### 3. Configure Caddy Wildcard Preview (`preview-<name>.jkey.ir`)
Use `caddy/Caddyfile.preview` with a single-level DNS `A` record (`*.jkey.ir` pointing to your server IP, compatible with Cloudflare orange-cloud Proxied SSL) and reload Caddy once:
```bash
docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile
```

#### 4. Build and start with Docker Compose
```bash
docker compose up -d --build control-plane
docker compose exec -T control-plane wget -qO- http://127.0.0.1:3000/health; echo ""
# Expected: {"ok":true,"version":"1.7.0"}
```

#### 5. Run unit tests (12/12 passing)
```bash
docker cp ./control-plane/server.test.js ai-control-plane:/app/server.test.js
docker compose exec -T control-plane node --test /app/server.test.js
```

### 🔌 Usage Example (Assign Live Preview Domain)

```bash
curl -X POST https://api.your-domain.com/mcp \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_API_TOKEN" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/call",
    "params": {
      "name": "domain_manage",
      "arguments": {
        "op": "assign",
        "project_id": "proj_xxxxxxxxxxxx",
        "subdomain": "my-vite-app",
        "publish_dir": "dist"
      }
    }
  }'
```

### 🔒 Security Highlights
* **Timing-safe Bearer auth** (`crypto.timingSafeEqual`)
* **Path traversal protection** (`resolveSafePath`) & strict `project_id` validation
* **Automatic secret redaction** (`API_TOKEN`, Bearer tokens, OpenAI/GitHub keys, passwords)
* **Built-in rate limiting** (`X-RateLimit-Limit` / `X-RateLimit-Remaining`, HTTP `429`)
* **Audit log rotation** (`audit.jsonl` rotates automatically at 5 MB)
* **Encrypted at rest** (`secrets.enc.json` using AES-256-GCM)

---

## 🇮🇷 مستندات فارسی

**AI Dev MCP** یک کنترل‌پلین سبک، سریع، **مستقل از زبان (Language-Agnostic)** و استاندارد **Model Context Protocol (MCP)** است که به‌طور ویژه برای **سرورهای VPS کم‌مصرف** (اجرای روان روی ۲ هسته CPU و ۴ گیگابایت RAM) طراحی شده است. این سرور به ایجنت‌های هوش مصنوعی (مانند Cursor، Claude Desktop و کلاینت‌های اختصاصی) یک محیط توسعه ایزوله، امن و **به‌شدت بهینه از نظر مصرف توکن** با پشتیبانی از مدیریت Git/GitHub، کش دو سطحی، مخزن رمزنگاری‌شده کلیدها و **پیش‌نمایش زنده پروژه‌ها با ساب‌دامنه Wildcard** ارائه می‌دهد.

### ✨ ویژگی‌های کلیدی و برتری‌ها نسبت به MCPهای رایج

* **کاهش ۶۰ تا ۹۰ درصدی مصرف توکن:** فشرده‌سازی قطعی (Deterministic) خروجی ترمینال، حذف کدهای ANSI، ادغام خطوط تکراری، کوتاه‌سازی هوشمند میانه لاگ‌های طولانی و خواندن محدوده‌ای فایل‌ها (`start_line` / `end_line`).
* **پیش‌نمایش زنده پروژه‌ها بدون Reload کردن Caddy:** با ابزار **`domain_manage`** و الگوی تک‌سطحی **`preview-<name>.jkey.ir`** (کاملاً سازگار با رکورد `*.jkey.ir` و ابر نارنجی Cloudflare Universal SSL)، هر پروژه بیلدشده (مثل **Vite + React + TypeScript**) بلافاصله لینک زنده اختصاصی خودش را دریافت می‌کند.
* **هوش کدبیس مستقل از زبان:** ابزارهای `get_project_map`، `search_code`، `get_file_outline`، `get_dependency_graph` و `get_diff_impact` روی پروژه‌های **Node.js، PHP، Python، Go و Rust** بدون نیاز به تنظیمات اضافه کار می‌کنند.
* **کش دو سطحی L1 + L2 بدون دیتابیس خارجی:**
  * **L1:** حافظه داخلی Node.js (`Map` با الگوریتم LRU) برای پاسخ‌دهی آنی در درخواست‌های متوالی.
  * **L2:** فایل باینری `v8.serialize` روی دیسک برای بازیابی سریع پس از ری‌استارت کانتینر.
* **مخزن پویای رمزنگاری‌شده (`Encrypted Secret Vault`):** هیچ توکنی هاردکد نمی‌شود! ایجنت می‌تواند با `secret_set` توکن‌های GitHub و CI/CD را به‌صورت رمزنگاری‌شده (**AES-256-GCM**) در سطح کل سیستم یا اختصاصی برای هر پروژه ذخیره و استفاده کند.
* **مدیریت امن Git و GitHub (`git_op`):** انجام تمام کارهای روزمره (`status`، `diff`، `log`، `branch_list`، `checkout`، `add`، `commit`، `tag`، `remote_set`، `pull`، `push`) با تزریق موقت توکن از طریق `http.extraHeader` (بدون ذخیره در `.git/config`) و **مسدودسازی کامل `force push`**.
* **امنیت و ایزوله‌سازی Production-Grade:** اجرای دستورات در کانتینر Docker موقت و بدون اینترنت (`--rm --network=none --memory=1g --cpus=1.5`)، مقایسه `timingSafeEqual` روی توکن، جلوگیری از Path Traversal، فیلتر نشت کلیدهای حساس (`redactSecrets`)، محدودیت نرخ درخواست (Rate Limit) و چرخش خودکار لاگ `audit.jsonl`.
* **بدون وابستگی سنگین:** تمام قابلیت‌های کش، رمزنگاری، Rate Limiter، سرویس‌دهی استاتیک پیش‌نمایش و چرخش لاگ فقط با ماژول‌های داخلی Node.js پیاده‌سازی شده‌اند.

### 🚀 راهنمای نصب و راه‌اندازی سریع

#### ۱. دریافت سورس از GitHub
```bash
git clone https://github.com/MeSoheili/ai-dev-mcp.git /srv/ai-dev
cd /srv/ai-dev
```

#### ۲. تنظیم متغیرهای محیطی (`.env`)
یک فایل `.env` در مسیر `/srv/ai-dev` بسازید:
```env
PORT=3000
API_TOKEN=یک_توکن_امن_و_تصادفی_قرار_دهید
WORKSPACES_DIR=/workspaces
HOST_WORKSPACES_DIR=/srv/ai-dev/workspaces
DATA_DIR=/data
LOGS_DIR=/logs
SANDBOX_IMAGE=ai-sandbox:latest
PREVIEW_ROOT_DOMAIN=jkey.ir
PREVIEW_SUBDOMAIN_PREFIX=preview-
```

#### ۳. تنظیم یک‌باره Caddy برای ساب‌دامنه Wildcard (`preview-<name>.jkey.ir`)
محتوای فایل `caddy/Caddyfile.preview` را در `caddy/Caddyfile` قرار داده و یک‌بار Caddy را Reload کنید:
```bash
docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile
```

#### ۴. بیلد و اجرا با Docker Compose
```bash
docker compose up -d --build control-plane
docker compose exec -T control-plane wget -qO- http://127.0.0.1:3000/health; echo ""
# خروجی مورد انتظار: {"ok":true,"version":"1.7.0"}
```

#### ۵. اجرای تست‌های یونیت (۱۲ تست موفق)
```bash
docker cp ./control-plane/server.test.js ai-control-plane:/app/server.test.js
docker compose exec -T control-plane node --test /app/server.test.js
```

### 🔌 نمونه استفاده از API

درخواست‌های MCP از طریق `POST /mcp` با هدر `Authorization: Bearer <API_TOKEN>` ارسال می‌شوند:

```bash
curl -X POST https://api.your-domain.com/mcp \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_API_TOKEN" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/call",
    "params": {
      "name": "domain_manage",
      "arguments": {
        "op": "assign",
        "project_id": "proj_xxxxxxxxxxxx",
        "subdomain": "my-vite-app",
        "publish_dir": "dist"
      }
    }
  }'
```

---

## License

MIT License © [MeSoheili](https://github.com/MeSoheili)