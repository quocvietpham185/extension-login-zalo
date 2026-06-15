# Zalo QR Login Extension

Chrome Extension để quét mã QR Zalo trực tiếp trong trình duyệt, sau đó đồng bộ session cookies về backend API — **bypass production block** khi deploy lên server.

## Vấn đề giải quyết

Khi deploy backend lên production (VPS/Docker), Zalo **block** việc quét QR vì:
- Playwright browser chạy headless trên server bị detect
- IP server không phải IP cá nhân → bị rate limit/block
- Cross-origin issues với Zalo web

Extension **chạy trên trình duyệt thực** của user → Zalo không block.

## Kiến trúc

```
┌──────────────────────────┐       ┌────────────────────┐
│  Chrome Extension        │       │  Backend Server     │
│                          │       │  (FastAPI)          │
│  1. Mở tab chat.zalo.me  │       │                    │
│  2. Capture QR từ DOM    │       │                    │
│  3. Hiển thị QR ở popup  │       │                    │
│  4. Detect login success  │──────▶│  POST /api/zalo/   │
│  5. Extract cookies      │       │    auth/import-     │
│  6. Gửi cookies về API   │       │    session          │
│                          │       │                    │
│                          │       │  → Tạo session     │
│                          │       │  → Save ZCA auth   │
│                          │       │  → Start listener  │
│                          │       │  → First-time sync │
└──────────────────────────┘       └────────────────────┘
```

## Cài đặt Extension

### Bước 1: Tạo icons (chỉ chạy 1 lần)

```bash
cd f:\Nam_3\work-security-zone\zalo-qr-login-extension
node generate_icons.js
```

### Bước 2: Load Extension vào Chrome

1. Mở Chrome → `chrome://extensions/`
2. Bật **Developer mode** (góc phải trên)
3. Click **"Load unpacked"**
4. Chọn thư mục `f:\Nam_3\work-security-zone\zalo-qr-login-extension`
5. Extension xuất hiện trên toolbar

### Bước 3: Cấu hình

1. Click icon Extension trên toolbar
2. Nhập:
   - **Backend URL**: `http://localhost:8000` (hoặc URL production)
   - **API Key**: API key của backend (cùng giá trị `API_KEY` trong `.env`)
   - **Zalo Account ID**: ID tài khoản (ví dụ: `agent-zalo-1`)
3. Click **"💾 Lưu cấu hình"**

## Sử dụng

### Flow tự động (khuyến nghị)

1. Click **"🔗 Mở Zalo & Lấy QR"** trong popup
2. Extension sẽ mở tab `chat.zalo.me`
3. QR code hiển thị trong popup
4. **Quét QR bằng app Zalo** trên điện thoại
5. Extension tự detect login → extract cookies → gửi về backend
6. Backend tạo session confirmed → bắt đầu sync & listener

### Flow thủ công

Nếu đã login Zalo trên trình duyệt:
1. Mở `chat.zalo.me` trong tab
2. Click **"🔄 Đồng bộ session thủ công"** trong popup
3. Extension lấy cookies từ browser → gửi về backend

## Cấu trúc thư mục

```
zalo-qr-login-extension/
├── manifest.json        # Extension manifest V3
├── background.js        # Service worker: cookie extraction, API calls
├── content.js           # Injected vào Zalo: capture QR, detect login
├── popup.html           # UI popup
├── popup.css            # Styles
├── popup.js             # Popup logic
├── generate_icons.js    # Script tạo icons
├── icons/
│   ├── icon16.png
│   ├── icon48.png
│   └── icon128.png
└── README.md
```

## Backend API Endpoint

Extension gửi cookies đến:

```
POST /api/zalo/auth/import-session
```

**Headers:**
```
Content-Type: application/json
X-API-Key: <api_key>
X-User-ID: <user_id>
```

**Body:**
```json
{
  "user_id": "agent-zalo-1",
  "cookies": "{\"cookies\":[{\"key\":\"...\",\"value\":\"...\",\"domain\":\".zalo.me\",...}]}",
  "source": "extension",
  "user_agent": "Mozilla/5.0 ..."
}
```

**Response:**
```json
{
  "user_id": "agent-zalo-1",
  "session_id": "agent-zalo-1--abc123...",
  "status": "confirmed",
  "source": "extension",
  "message": "Session imported successfully..."
}
```

## Lưu ý

- Extension chỉ hoạt động trên **Chrome/Edge/Brave** (Chromium-based)
- Cookies Zalo có **thời hạn** → cần quét QR lại khi session hết hạn
- Backend cần **bật CORS** cho domain extension (đã xử lý qua `host_permissions`)
- Nếu backend ở HTTPS, cần thêm URL vào `host_permissions` trong `manifest.json`
