---
name: slabs-release-and-audio
description: >-
  Runbook phát hành phiên bản mới (version bump, đồng bộ route gương, kiểm thử tự động,
  cập nhật PROJECT_MANUAL.md) và tiêu chuẩn kỹ thuật cho hệ thống phát âm MP3 0ms vượt nút
  gạt im lặng iPhone trong repo School_NoteBook / S-LABS.
---

# S-LABS Release & Mobile Audio Runbook

## 1. Quy trình phát hành phiên bản (Version Bump Checklist)
Khi nâng lên phiên bản `X.Y.Z`:
1. Cập nhật số hiệu phiên bản & query `?v=X.Y.Z` đồng bộ tại:
   - `version.json` (`version`, `updatedAt`, `notes`)
   - `sw.js` (`CACHE_NAME = 'schooldb-vX.Y.Z'` và danh sách `PRECACHE_URLS`)
   - `shared/note-schema.js` (`VERSION: 'X.Y.Z'`)
   - `vocab.html`, `water/vocab/index.html`, `app.html`, `index.html`, `mini.html`
   - `PROJECT_MANUAL.md` (tiêu đề, mục changelog mới nhất, dòng footer)
2. Copy đồng bộ các route gương trên PowerShell:
   ```powershell
   Copy-Item vocab.html school/vocab/index.html -Force
   Copy-Item vocab.html school/eb/index.html -Force
   Copy-Item app.html school/index.html -Force
   Copy-Item app.html water/index.html -Force
   Copy-Item mini.html school/mini/index.html -Force
   Copy-Item mini.html water/mini/index.html -Force
   ```
3. Kiểm thử tự động trước khi commit & push:
   - `node --check api/tts.js`, `node --check app.js`, `node --check sw.js`, `node --check shared/note-schema.js`.
   - Kiểm tra JSON hợp lệ (`version.json`, `vercel.json`, `manifest-w-vocab.json`, `water/vocab/data/ielts-1000.json`).
   - Kiểm tra cú pháp `<script>` nội tuyến trong `vocab.html`, `water/vocab/index.html`, `app.html`, `index.html` bằng `new Function(...)`.
   - Xác minh rewrite trong `vercel.json` không chặn `/water/vocab/data/ielts-1000.json` hay `/water/vocab/icon-192.svg`.
4. Kiểm tra `git status` trước khi `git add` (tránh commit nhầm file đang sửa dở ở tab khác hoặc file Excel nguồn chưa cần đẩy).

## 2. Tiêu chuẩn âm thanh iPhone / Android (0ms & Vượt nút gạt im lặng)
- **Server (`api/tts.js`)**: Trả `audio/mpeg`, hỗ trợ đầy đủ `Accept-Ranges: bytes` và `HTTP 206 Partial Content` (Safari iOS gửi `Range: bytes=0-1` trước), có in-memory LRU cache (250 mục) và `Promise.all` cho câu dài đa đoạn.
- **Client (`vocab.html`, `water/vocab/index.html`, `app.js`)**:
  - Tái sử dụng **1 phần tử `new Audio()` duy nhất** (`playsInline = true`, mở khóa bằng silent WAV data URI ở cú chạm đầu tiên) để Chế độ Đi Đường không bị iOS chặn `NotAllowedError`.
  - Bật `navigator.audioSession.type = 'playback'`.
  - Prefetch thẻ hiện tại + 2 thẻ kế tiếp vào RAM `blob:` URL + lưu bền bỉ trong `Cache Storage` (`school-tts-cache-v1`).
  - Fallback sang Web Speech API khi offline (không dùng câu mồi `SpeechSynthesisUtterance(' ')`, tránh chọn giọng `Siri` chưa tải trên iOS).
