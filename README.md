# Baby Bites Server 🍼

API server cho ứng dụng Baby Bites — trợ lý dinh dưỡng ăn dặm cho bé, sử dụng Gemini AI.

## Tính năng

| Endpoint | Mô tả |
|----------|-------|
| `POST /api/generate-meal-plan` | Tạo thực đơn ăn dặm 7 ngày (21 bữa) |
| `POST /api/swap-suggestions` | Gợi ý 6 món thay thế |
| `POST /api/replacement-meal` | Tạo 1 món thay thế cụ thể |
| `POST /api/recognize-ingredients` | Nhận diện nguyên liệu từ ảnh (Vision) |
| `POST /api/suggestions-from-ingredients` | Gợi ý món từ nguyên liệu có sẵn |
| `GET /health` | Health check |

## Cài đặt

```bash
# Clone repo
git clone <repo-url>
cd baby-bites-server

# Cài dependencies
npm install

# Tạo file .env (copy từ mẫu hoặc tự tạo)
cp .env.example .env
# Sửa GEMINI_API_KEY trong .env
```

## Chạy

```bash
# Development (auto-reload khi thay đổi code)
npm run dev

# Production
npm start
```

Server mặc định chạy ở port `3000`. Đổi bằng biến `PORT` trong `.env`.

## Environment Variables

| Biến | Bắt buộc | Mô tả |
|------|----------|-------|
| `GEMINI_API_KEY` | ✅ | API key từ [AI Studio](https://aistudio.google.com/apikey) |
| `API_KEY` | ❌ | Key xác thực client (header `x-api-key`). Bỏ trống = không yêu cầu auth |
| `PORT` | ❌ | Port server (mặc định: 3000) |

## Docker

```bash
# Build
docker build -t baby-bites-server .

# Run
docker run -d --name baby-bites \
  --env-file .env \
  -p 3000:3000 \
  baby-bites-server
```

## Ví dụ request

```bash
# Health check
curl http://localhost:3000/health

# Tạo thực đơn 7 ngày
curl -X POST http://localhost:3000/api/generate-meal-plan \
  -H "Content-Type: application/json" \
  -d '{
    "ageInMonths": 8,
    "teethCount": 2,
    "feedingMethod": "truyen thong",
    "allergies": ["trứng"]
  }'
```
