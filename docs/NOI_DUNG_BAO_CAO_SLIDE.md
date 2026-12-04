# Nội dung bổ sung cho báo cáo và slide

Dùng sơ đồ mới `docs/diagrams/arch.png` và `docs/diagrams/deploy.png` (đã có Prometheus, Grafana, ngrok).

## 1. Giám sát hệ thống (Prometheus + Grafana)

**Báo cáo.** Mỗi service (gateway, identity, scheduling, billing, records, tele, notify, mock-externals) mở `GET /metrics` theo định dạng Prometheus: số yêu cầu theo route và mã trạng thái, độ trễ (histogram), số sự kiện gửi, nhận, thử lại và vào dead-letter, số sự kiện outbox chưa gửi, bộ nhớ, CPU, độ trễ vòng lặp sự kiện. Prometheus (cổng 9090) quét mỗi 15 giây, kể cả RabbitMQ qua plugin `rabbitmq_prometheus` (cổng 15692). Grafana (cổng 3000) tự nạp dashboard "SINA Clinic - Giám sát hệ thống" gồm 15 biểu đồ. Cả hai chỉ mở trên `127.0.0.1`. Endpoint `/metrics` trả 404 khi yêu cầu đi qua tunnel công khai nên không lộ ra Internet.

**Slide (3 gạch đầu dòng).**
- Mỗi service có `/metrics`; Prometheus quét 15 giây, cả RabbitMQ
- Grafana: 15 biểu đồ (yêu cầu, độ trễ, sự kiện, dead-letter, outbox, tài nguyên)
- `/metrics` không lộ qua Internet (404 khi có `x-forwarded-for`)

Ảnh minh họa: chụp dashboard Grafana sau khi chạy `node scripts/seed.js` hoặc `npm test`.

## 2. Truy cập từ Internet (ngrok / Cloudflare Tunnel)

**Báo cáo.** Hệ thống chạy cục bộ nên để giảng viên hoặc người dùng ngoài mạng truy cập, nhóm dùng tunnel: `TRUST_PROXY=1 docker compose --profile public up -d ngrok gateway` (cần `NGROK_AUTHTOKEN`), hoặc Cloudflare Tunnel không cần tài khoản. Tunnel chỉ chuyển tiếp tới gateway `:8080`; các service nội bộ, MongoDB, RabbitMQ, Prometheus và Grafana không bị mở ra ngoài. `TRUST_PROXY=1` giúp gateway lấy đúng IP client cho giới hạn tần suất.

**Slide.**
- ngrok / Cloudflare Tunnel (profile `public`) chuyển tiếp tới gateway :8080
- Chỉ gateway lộ ra; `/internal`, `/webhooks`, `/metrics` bị chặn
- `TRUST_PROXY=1` để rate limit theo IP thật

## 3. B3: Refresh token

**Báo cáo.** Đăng nhập trả access token (JWT) sống 15 phút và refresh token sống 7 ngày. Refresh token chỉ lưu dạng SHA-256 trong `identity_db.refresh_tokens`, có chỉ mục TTL tự xóa khi hết hạn. Mỗi lần dùng, token được xoay vòng; nếu token cũ bị dùng lại thì thu hồi cả chuỗi phiên (phát hiện bị đánh cắp). `POST /api/identity/refresh` đổi token, `POST /api/identity/logout` thu hồi phiên; giao diện tự gia hạn khi gặp 401. Được kiểm thử bằng unit test và e2e mục 11b.

**Slide.**
- Access token 15 phút + refresh token 7 ngày
- Xoay vòng mỗi lần dùng; dùng lại token cũ thì thu hồi cả chuỗi
- Chỉ lưu SHA-256, chỉ mục TTL tự xóa

## 4. B6: Transactional outbox

**Báo cáo.** Mỗi service ghi sự kiện vào collection `outbox` của database mình trước, rồi một relay gửi lên RabbitMQ và chỉ đánh dấu `sent: true` khi broker xác nhận. Gửi lỗi thì thử lại (quét mỗi 3 giây), bản ghi đã gửi cũ hơn 1 ngày bị dọn. Nhờ vậy sự kiện không mất khi RabbitMQ tạm lỗi hoặc service chết sau khi ghi. Sự kiện được giao ít nhất một lần nên consumer xử lý idempotent. **Hạn chế:** outbox chưa cùng giao dịch với ghi nghiệp vụ vì MongoDB đơn lẻ không có giao dịch nhiều document (cần replica set); rủi ro chỉ còn khi service chết đúng giữa hai lần ghi.

**Slide.**
- Ghi sự kiện vào `outbox` trước, relay gửi RabbitMQ, broker xác nhận mới đánh dấu đã gửi
- Không mất sự kiện khi broker lỗi; giao ít nhất một lần, consumer idempotent
- Hạn chế: chưa cùng giao dịch với dữ liệu nghiệp vụ (cần replica set)
