---
description: Quy chuẩn bất biến cho hệ sinh thái S-LABS (S-Note, S-Pad, S-Vocab và Bạn Thủy Học Tiếng) trong repo School_NoteBook.
---

# Quy Chuẩn Dự Án School_NoteBook (S-LABS)

## 1. Phân tách dữ liệu tuyệt đối giữa 2 nhánh người dùng
- **Nhánh School (`user: 'school'`)**: S-Note (`/school`), S-Pad (`/school/mini`), S-Vocab (`/school/vocab`, `/school/eb`, `vocab.html`). Có bộ từ chuyên ngành ô tô/HIL + IELTS 6.5.
- **Nhánh Water (`user: 'water'`)**: S-Note Water (`/water`), S-Pad Water (`/water/mini`), **Bạn Thủy Học Tiếng** (`/water/vocab`, `water/vocab/index.html`).
  - Giữ trọn thương hiệu **Bạn Thủy Học Tiếng**, logo **Bé Giọt Nước** (`water/vocab/icon-192.svg`), tông pastel kem-hồng (`#FFFDF9` / `#FF85A1`), font **Nunito**.
  - **Tuyệt đối không trộn** từ HIL, tiếng Trung/HSK, hoặc dữ liệu `user: 'school'` vào `/water/vocab`. Dữ liệu 1.000 từ IELTS 6.5 nằm tại `water/vocab/data/ielts-1000.json`; tiến độ Cloud lưu riêng tại `water_vocab_state/water`.

## 2. Đồng bộ file Route Gương (Mirrored Routes)
Mỗi khi chỉnh sửa file gốc, **bắt buộc** copy đồng bộ ngay sang các bản gương vật lý:
- `vocab.html` → `school/vocab/index.html` và `school/eb/index.html`
- `app.html` → `school/index.html` và `water/index.html`
- `mini.html` → `school/mini/index.html` và `water/mini/index.html`

## 3. Ràng buộc Service Worker (`sw.js`) & Routing (`vercel.json`)
- Trong `sw.js`: **KHÔNG bao giờ** intercept `/api/`, `/version.json`, request có header `range`, `destination === 'audio' | 'video'`, hoặc `translate.google*` (sẽ làm hỏng HTTP 206 trên Safari iOS).
- Trong `sw.js` `activate` và các hàm force-update: **luôn giữ lại** cache âm thanh `school-tts-cache-v1`.
- Trong `vercel.json`: **KHÔNG dùng** wildcard `/water/vocab/(.*)` che mất file tĩnh — luôn giữ negative lookahead `/water/vocab/((?!data/|icon-).*)`.

## 4. Hiệu năng dữ liệu lớn (1.000+ từ)
- Hàm đọc trạng thái từ (`getWordState`) **phải thuần túy (non-mutating)**, trả về hằng số mặc định đóng băng khi chưa có tiến độ. Chỉ cấp phát object vào `progressMap` qua `ensureWordState()` khi người dùng thực sự ôn, đánh dấu hoặc lưu từ.
- Lập chỉ mục theo chủ đề (`wordsByTopic` Map) để lọc `O(1)` và debounce ô tìm kiếm (~120ms).

## 5. Tài liệu thay đổi
- Mọi đợt release có tính năng/tối ưu quan trọng cần cập nhật thêm mục changelog mới nhất vào `PROJECT_MANUAL.md`.
