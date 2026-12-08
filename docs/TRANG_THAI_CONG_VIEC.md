# Trạng thái công việc so với tài liệu bàn giao (cập nhật 01/12/2026)

Ký hiệu: XONG = đã làm và đã kiểm tra bằng `node --check` hoặc unit test; CHUA CHAY = đã viết nhưng chưa chạy được (môi trường soạn không có Docker, MongoDB, RabbitMQ, Internet); CHUA LAM.

## 2.1 Code và bảo mật
| # | Trạng thái | Ghi chú |
|---|---|---|
| A1 | XONG (code), CHUA CHAY (e2e) | Giới hạn độ dài ở identity và records, `C.email`, body 100KB, 413 và 400 `BAD_JSON`. Test ở e2e mục 11 |
| A2 | CHUA CHAY (75 kiểm tra sau B3) | Không có `fixes.patch` trong zip nên không dùng được bản 64 test. `tests/e2e.js` được cập nhật tay: thanh toán có OTP, OTP email, 7 kiểm tra bảo mật mới, phân trang: **68 kiểm tra** |
| A3 | XONG (lock), CHUA CHAY audit | `package-lock.json` đã ở nodemailer 10.6.1 (cần từ 10.0.9). Còn chạy `npm audit --omit=dev` để xác nhận 0 lỗ hổng |
| A4 | XONG (code) | 20 lần/phút/IP cho login, register, verify-email, resend-otp; dọn bộ nhớ mỗi phút |
| A5 | XONG (code) | `common/index.js`: mất kết nối hoặc lỗi kênh RabbitMQ thì `process.exit(1)` |
| A6 | XONG | `npm ci`, `USER node` |
| A7 | XONG | `.env.example` không còn email thật. **Vẫn cần đổi mật khẩu ứng dụng Gmail cũ và cân nhắc repo private vì lịch sử Git còn giá trị cũ** |
| A8 | XONG (code), CHUA CHAY | `scripts/seed.js` (dùng API thật + verify-email), README có hướng dẫn |
| A9 | XONG | `.github/workflows/ci.yml` |
| A10 | XONG | README cập nhật |

## 2.2 Tính năng và chất lượng
| # | Trạng thái | Ghi chú |
|---|---|---|
| B1 | XONG (code), CHUA CHAY | OTP email 6 số, 10 phút, giao diện nhập OTP |
| B2 | XONG | `docs/api-catalog.js` sinh `docs/openapi/*.json`; Swagger UI tại `/docs` (cần Internet cho cdnjs) |
| B3 | XONG (code), CHUA CHAY | Refresh token: access token 15 phút, refresh token 7 ngày, xoay vòng, phát hiện dùng lại, `/refresh`, `/logout`, giao diện tự gia hạn. Test e2e mục 11b |
| B4 | XONG, 49 test đạt | `npm run test:unit`; logic tách sang `common/rules.js` |
| B5 | CHUA CHAY | `npm run test:concurrency`; phần mô phỏng đã nằm trong unit test |
| B6 | XONG (code, 5 unit test đạt), CHUA CHAY (e2e) | `common/outbox.js`, collection `outbox` ở mỗi database. Chưa cùng giao dịch với ghi nghiệp vụ, xem README mục Hạn chế |
| B7 | KHÔNG THỰC HIỆN (quyết định của nhóm) | Nêu như hạn chế: MongoDB chưa bật xác thực |
| B8 | XONG (code) | Healthcheck và `depends_on` điều kiện healthy (đã kiểm tra cú pháp YAML) |
| B9 | XONG (code) | Gateway sinh `x-request-id`, service ghi log các yêu cầu không phải GET |
| B10 | XONG (code) | `scripts/replay-dlq.js`, có `--dry-run` và `--service=` |
| B11 | XONG (code) | `?page=&limit=` kèm header `X-Total-Count`; giao diện vẫn xem tối đa 100 mục |
| B12 | CHUA LAM | Chưa rà soát giao diện trên điện thoại |

## 2.3 đến 2.4 Tài liệu
Báo cáo (C1 đến C10, D1 phần nội dung), slide 14 trang (D2), kịch bản demo và 20 câu hỏi bảo vệ (D3, D4) nằm ngoài thư mục repo cùng gói này; sơ đồ nguồn nằm ở `docs/diagrams/`. D5 (kiểm tra máy sạch) chưa làm, xem Phụ lục C của báo cáo.

**Lưu ý:** tài liệu bàn giao thiếu mục 4 đến 9 (bảng use case, đặc tả, sơ đồ tham khảo, ADR, câu hỏi). Danh sách 26 use case được dựng lại từ code; chỉ giữ cố định UC16 = webhook VNPay như mục 3 yêu cầu. Cần đối chiếu với bản gốc của chủ dự án nếu có.

## Cập nhật 08/12/2026: rà soát diagram và tài liệu cho khớp code (không đổi code)
XONG: sửa diagram, ERD và tài liệu theo đúng hành vi code hiện có.
- Sơ đồ: seq4 (nhánh hủy 0% giữ hóa đơn PAID), seq6 (cả hai vắng tính là bệnh nhân vắng), ER scheduling (slots 1-n appointments, thêm field báo bận), st_slot, st_appt, arch, deploy; tách ER tele và notify; use case bỏ các "actor" thực chất là thành phần nội bộ (Gateway, Event Bus, Rule Engine, Slot Lock...), thêm UC27 đến UC34; bỏ `usecase.png` (không có nguồn, thay bằng uc_a, uc_b, uc_c); thêm seq7 đến seq11 (đổi lịch, thanh toán lỗi, nghỉ phép, báo bận, đăng nhập/refresh).
- Tài liệu: giờ tối thiểu 30 giờ/tuần (trước ghi nhầm 8), số unit test 54, bổ sung luật giờ tối thiểu và báo bận vào README, ghi vào mục Hạn chế các điểm code chưa xử lý.
CHUA SỬA (lỗi trong code, chỉ được ghi vào Hạn chế): webhook chưa đối chiếu số tiền; đổi lịch sang slot khác phí làm hóa đơn lệch; saga hoàn tiền chưa có job đối soát.
CHUA LAM: đổi mật khẩu Gmail cũ (A7), `npm audit` (A3), kiểm tra máy sạch (D5), giao diện điện thoại (B12), đặc tả use case, sequence diagram cho kiểm tra giấy phép định kỳ và nhắc lịch.
