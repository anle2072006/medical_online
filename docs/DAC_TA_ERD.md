# Đặc tả ERD

## 0. Tham chiếu giữa các database

![xref](diagrams/xref.png)

| Từ | Trường | Tham chiếu tới | Cách giữ |
|---|---|---|---|
| scheduling_db.appointments | patient_id, doctor_id | identity_db.users.id | Chỉ lưu id; tên sao chép lúc đặt lịch |
| scheduling_db.doctors_cache | id | identity_db.users.id | Bản sao cập nhật bằng sự kiện doctor.* |
| billing_db.invoices | appointment_id | scheduling_db.appointments.id | Tạo khi nhận appointment.requested |
| billing_db.invoices | patient_id | identity_db.users.id | Chỉ lưu id |
| records_db.appts | appointment_id | scheduling_db.appointments.id | Bản sao tối thiểu từ appointment.confirmed |
| records_db.records, prescriptions | patient_id, doctor_id | identity_db.users.id | Chỉ lưu id |
| tele_db.sessions | appointment_id | scheduling_db.appointments.id | Tạo khi nhận appointment.confirmed |
| tele_db.sessions | patient_id, doctor_id | identity_db.users.id | Chỉ lưu id |
| notify_db.users | id | identity_db.users.id | Bản sao email và tên từ user.registered, user.otp_issued |
| notify_db.reminders | appointment_id | scheduling_db.appointments.id | Tạo khi nhận appointment.confirmed |

## 1. ERD Identity (identity_db)

![ERD Identity (identity_db)](diagrams/er_identity.png)

Quan hệ: users 1-0..1 doctors (chỉ vai trò doctor); users 1-n doctor_status_log, doctor_absences, refresh_tokens, tất cả theo user id.

| Collection | Trường | Kiểu | Khóa / chỉ mục | Mô tả |
|---|---|---|---|---|
| users | id | string | PK, duy nhất | Mã người dùng (uuid) |
| users | email | string | Duy nhất | Email viết thường, tối đa 120 ký tự |
| users | password_hash | string |  | Băm bcrypt của mật khẩu (6 đến 72 ký tự) |
| users | role | string |  | patient hoặc doctor |
| users | full_name | string |  | Họ tên, 1 đến 100 ký tự |
| users | phone, dob | string |  | Số điện thoại, ngày sinh (không bắt buộc) |
| users | verified | bool |  | false cho đến khi nhập đúng OTP; tài khoản cũ không có trường này được coi là đã xác minh |
| users | otp_hash | string |  | HMAC của OTP 6 số, không lưu mã gốc |
| users | otp_expires | string (ISO) |  | Hạn OTP (10 phút) |
| users | otp_tries | int |  | Số lần nhập sai, tối đa 5 |
| users | otp_sent_at | long (ms) |  | Lần gửi OTP gần nhất, cách nhau tối thiểu 60 giây |
| users | created_at | string (ISO) |  | Thời điểm tạo |
| doctors | user_id | string | PK logic, duy nhất, FK users.id | Hồ sơ hành nghề của bác sĩ |
| doctors | specialty | string |  | Chuyên khoa (thuộc danh sách /specialties) |
| doctors | license_no | string |  | Số giấy phép hành nghề, tối đa 30 ký tự |
| doctors | license_expiry | string / null |  | Ngày hết hạn giấy phép do Doctor Verification trả về |
| doctors | status | string | Chỉ mục | FSM: registered, verifying, active, rejected, on_leave, suspended, deactivated |
| doctors | reason | string / null |  | Mã lý do của trạng thái hiện tại |
| doctors | verify_attempts | int |  | Số lần nộp hồ sơ, tối đa 3 |
| doctors | suspended_until | string / null |  | Hạn tạm khóa do vắng mặt (7 ngày) |
| doctor_status_log | doctor_id | string | Chỉ mục, FK users.id | Bác sĩ có trạng thái thay đổi |
| doctor_status_log | from_status, to_status | string |  | Trạng thái trước và sau |
| doctor_status_log | reason | string / null |  | Mã lý do chuyển trạng thái |
| doctor_status_log | at | string (ISO) |  | Thời điểm chuyển |
| doctor_absences | doctor_id | string | FK users.id | Bác sĩ vắng mặt |
| doctor_absences | appointment_id | string | Duy nhất | Lịch hẹn bị vắng; duy nhất nên mỗi lịch chỉ tính một lần |
| doctor_absences | at | string (ISO) |  | Thời điểm ghi nhận (đếm 3 lần trong 30 ngày thì tạm khóa) |
| refresh_tokens | id | string | PK | Mã bản ghi |
| refresh_tokens | user_id | string | FK users.id | Chủ sở hữu token |
| refresh_tokens | family | string | Chỉ mục | Mã chuỗi xoay vòng của một phiên đăng nhập; token cũ bị dùng lại thì thu hồi cả chuỗi |
| refresh_tokens | token_hash | string | Duy nhất | SHA-256 của refresh token, không lưu token gốc |
| refresh_tokens | revoked | bool |  | true khi đã dùng, đăng xuất hoặc bị thu hồi chuỗi |
| refresh_tokens | expires_at | Date | Chỉ mục TTL (expireAfterSeconds 0) | Hạn 7 ngày; MongoDB tự xóa bản ghi hết hạn |
| refresh_tokens | created_at | string (ISO) |  | Thời điểm cấp |
| outbox | id | string | PK, duy nhất | Bằng id của sự kiện (msg.id), nên ghi trùng bị từ chối |
| outbox | seq | long | Chỉ mục (sent, seq) | Số tăng dần trong tiến trình, giữ đúng thứ tự gửi |
| outbox | sent | bool | Chỉ mục (sent, seq) | false = chưa được RabbitMQ xác nhận; true = đã gửi |
| outbox | attempts | int |  | Số lần gửi lỗi |
| outbox | created_at | string (ISO) |  | Thời điểm ghi vào outbox |
| outbox | sent_at | string (ISO) |  | Thời điểm được xác nhận; bản ghi đã gửi cũ hơn 1 ngày bị dọn mỗi giờ |
| outbox | msg | object |  | Nội dung sự kiện { id, type, at, data } trong identity_db |

## 2. ERD Scheduling (scheduling_db)

![ERD Scheduling (scheduling_db)](diagrams/er_scheduling.png)

Quan hệ: doctors_cache 1-n shifts, leaves; shifts 1-n slots; slots 1-n appointments (qua slot_id; một slot được nhả rồi đặt lại sẽ có nhiều lịch theo thời gian, hold_appt trỏ lịch đang giữ); appointments 1-n appointment_log; doctors_cache 1-n coverage_alerts. patient_id, doctor_id là tham chiếu logic sang Identity.

| Collection | Trường | Kiểu | Khóa / chỉ mục | Mô tả |
|---|---|---|---|---|
| doctors_cache | id | string | PK, duy nhất | Mã bác sĩ (bản sao từ sự kiện doctor.*) |
| doctors_cache | full_name, specialty | string |  | Tên và chuyên khoa để hiển thị, không gọi sang Identity |
| doctors_cache | status | string |  | Trạng thái hồ sơ bác sĩ gần nhất; Rule Engine dùng để duyệt ca |
| shifts | id | string | PK, duy nhất | Mã ca làm việc |
| shifts | doctor_id | string | Chỉ mục (doctor_id, status) | Bác sĩ đăng ký ca |
| shifts | weekday | int |  | Thứ trong tuần, 0 đến 6 |
| shifts | start_time, end_time | string HH:MM |  | Giờ bắt đầu và kết thúc, nằm trong 07:00 đến 20:00 |
| shifts | slot_minutes | int |  | 15, 20, 30 hoặc 45 phút |
| shifts | fee | int |  | Phí mỗi lượt khám (đồng) |
| shifts | start_date | string (YYYY-MM-DD) |  | Ngày bắt đầu áp dụng ca |
| shifts | status | string |  | SUBMITTED, APPROVED, REJECTED, CANCELLED |
| shifts | reject_code | string / null |  | Mã luật bị vi phạm khi REJECTED |
| shifts | created_at | string (ISO) |  | Thời điểm đăng ký |
| leaves | id | string | PK, duy nhất | Mã kỳ nghỉ |
| leaves | doctor_id | string | Chỉ mục | Bác sĩ xin nghỉ |
| leaves | from_date, to_date | string (YYYY-MM-DD) |  | Khoảng ngày nghỉ |
| leaves | status | string |  | APPROVED, ACTIVE, ENDED |
| leaves | created_at | string (ISO) |  | Thời điểm đăng ký nghỉ |
| slots | id | string | PK, duy nhất | Mã slot |
| slots | doctor_id | string | Duy nhất (doctor_id, date, start); chỉ mục (doctor_id, status, date) | Bác sĩ của slot; chỉ mục duy nhất chống sinh trùng |
| slots | shift_id | string | Chỉ mục, FK shifts.id | Ca sinh ra slot |
| slots | date, start, end_time | string |  | Ngày, giờ bắt đầu, giờ kết thúc |
| slots | fee | int |  | Phí sao chép từ ca |
| slots | status | string |  | AVAILABLE, HELD, BOOKED, DONE, BLOCKED |
| slots | version | int |  | Số phiên bản cho optimistic locking, tăng mỗi lần giữ chỗ |
| slots | hold_appt | string / null |  | Lịch hẹn đang giữ slot |
| slots | block_reason | string / null |  | Lý do bị khóa (nghỉ phép, bác sĩ bị khóa...) |
| appointments | id | string | PK, duy nhất | Mã lịch hẹn |
| appointments | slot_id | string | FK slots.id | Slot được đặt |
| appointments | patient_id, patient_name | string | Chỉ mục patient_id | Bệnh nhân (tham chiếu Identity và tên sao chép) |
| appointments | doctor_id, doctor_name, specialty | string | Chỉ mục doctor_id | Bác sĩ và chuyên khoa (sao chép để hiển thị) |
| appointments | date, start | string |  | Ngày giờ khám |
| appointments | fee | int |  | Phí tại thời điểm đặt |
| appointments | status | string | Chỉ mục (status, expires_at) | FSM 10 trạng thái: pending, confirmed, failed, cancelled, rescheduled, in_progress, completed, no_show, refunding, refunded |
| appointments | expires_at | string (ISO) |  | Hạn giữ chỗ 15 phút |
| appointments | retry_count | int |  | Số lần thanh toán lỗi, tối đa 3 |
| appointments | cancelled_by | string / null |  | PATIENT, DOCTOR hoặc SYSTEM |
| appointments | refund_percent | int / null |  | 100, 50 hoặc 0 khi hủy |
| appointments | released | bool |  | Slot đã được nhả hay chưa (tránh nhả hai lần) |
| appointments | excused_at, excuse_reason, excuse_note | string / null |  | Bác sĩ báo bận đột xuất: thời điểm, lý do (EMERGENCY, SICK, FAMILY, OTHER), ghi chú tối đa 300 ký tự |
| appointments | excuse_counted | bool |  | true khi hết lượt miễn (2 lần/30 ngày): tính như một lần vắng mặt, phát doctor.cancel_counted |
| appointments | created_at | string (ISO) |  | Thời điểm đặt |
| appointment_log | appointment_id | string | Chỉ mục, FK appointments.id | Lịch hẹn có chuyển trạng thái |
| appointment_log | from_status, to_status | string |  | Trạng thái trước và sau (from_status = start khi tạo) |
| appointment_log | reason | string / null |  | Mã lý do (SLOT_HELD, LATE_PAYMENT...) |
| appointment_log | at | string (ISO) |  | Thời điểm chuyển |
| coverage_alerts | key | string | PK logic, duy nhất | doctor_id:tuần, mỗi bác sĩ chỉ cảnh báo một lần mỗi tuần |
| coverage_alerts | doctor_id | string | FK doctors_cache.id | Bác sĩ đăng ký chưa đủ giờ làm tối thiểu |
| coverage_alerts | week | string |  | Tuần bị cảnh báo (phát sự kiện doctor.low_hours) |
| coverage_alerts | at | string (ISO) |  | Thời điểm cảnh báo |
| outbox | id | string | PK, duy nhất | Bằng id của sự kiện (msg.id), nên ghi trùng bị từ chối |
| outbox | seq | long | Chỉ mục (sent, seq) | Số tăng dần trong tiến trình, giữ đúng thứ tự gửi |
| outbox | sent | bool | Chỉ mục (sent, seq) | false = chưa được RabbitMQ xác nhận; true = đã gửi |
| outbox | attempts | int |  | Số lần gửi lỗi |
| outbox | created_at | string (ISO) |  | Thời điểm ghi vào outbox |
| outbox | sent_at | string (ISO) |  | Thời điểm được xác nhận; bản ghi đã gửi cũ hơn 1 ngày bị dọn mỗi giờ |
| outbox | msg | object |  | Nội dung sự kiện { id, type, at, data } trong scheduling_db |

## 3. ERD Billing (billing_db)

![ERD Billing (billing_db)](diagrams/er_billing.png)

Quan hệ: invoices 1-n payments (mỗi lần thử thanh toán một giao dịch), invoices 1-n refunds. processed_ipn đứng riêng để chống xử lý webhook hai lần. appointment_id, patient_id là tham chiếu logic.

| Collection | Trường | Kiểu | Khóa / chỉ mục | Mô tả |
|---|---|---|---|---|
| invoices | id | string | PK, duy nhất | Mã hóa đơn |
| invoices | appointment_id | string | Duy nhất | Lịch hẹn (Scheduling); mỗi lịch đúng một hóa đơn |
| invoices | patient_id | string | Chỉ mục | Bệnh nhân (Identity) |
| invoices | amount | int |  | Số tiền (đồng) |
| invoices | status | string |  | PENDING, PAID, FAILED, REFUNDING, REFUNDED, VOID |
| invoices | attempts | int |  | Số lần tạo giao dịch thanh toán |
| invoices | created_at | string (ISO) |  | Thời điểm tạo |
| payments | id | string | PK | Mã lần thanh toán |
| payments | invoice_id | string | Chỉ mục (invoice_id, created_at giảm dần), FK invoices.id | Hóa đơn của lần thanh toán |
| payments | txn_ref | string | Duy nhất | Mã giao dịch gửi cổng thanh toán |
| payments | status | string |  | CREATED, SUCCESS, FAILED |
| payments | pay_url | string |  | Đường dẫn trang thanh toán VNPay giả lập |
| payments | created_at | string (ISO) |  | Thời điểm tạo |
| refunds | id | string | PK | Mã hoàn tiền |
| refunds | invoice_id | string | Chỉ mục, FK invoices.id | Hóa đơn được hoàn |
| refunds | percent | int |  | Tỷ lệ hoàn 100, 50 hoặc 0 |
| refunds | amount | int |  | Số tiền hoàn |
| refunds | status | string |  | PENDING (đã ghi, chưa gọi xong cổng) rồi DONE; ghi trước khi gọi cổng nên gọi lại không hoàn hai lần |
| refunds | refund_ref | string / null |  | Mã hoàn tiền do cổng trả về; null khi còn PENDING |
| refunds | created_at | string (ISO) |  | Thời điểm hoàn |
| processed_ipn | idempotency_key | string | Duy nhất | txnRef:status của webhook đã nhận; trùng và đã xử lý xong thì bỏ qua |
| processed_ipn | state | string |  | processing khi đang xử lý, done khi xong. Bản ghi processing quá 30 giây (lần trước chết giữa chừng) được xử lý lại; bản ghi cũ không có state coi như đã xong |
| processed_ipn | at | string (ISO) |  | Thời điểm nhận hoặc xử lý xong gần nhất |
| outbox | id | string | PK, duy nhất | Bằng id của sự kiện (msg.id), nên ghi trùng bị từ chối |
| outbox | seq | long | Chỉ mục (sent, seq) | Số tăng dần trong tiến trình, giữ đúng thứ tự gửi |
| outbox | sent | bool | Chỉ mục (sent, seq) | false = chưa được RabbitMQ xác nhận; true = đã gửi |
| outbox | attempts | int |  | Số lần gửi lỗi |
| outbox | created_at | string (ISO) |  | Thời điểm ghi vào outbox |
| outbox | sent_at | string (ISO) |  | Thời điểm được xác nhận; bản ghi đã gửi cũ hơn 1 ngày bị dọn mỗi giờ |
| outbox | msg | object |  | Nội dung sự kiện { id, type, at, data } trong billing_db |

## 4. ERD Records (records_db)

![ERD Records (records_db)](diagrams/er_records.png)

Quan hệ: appts 1-0..1 records (qua appointment_id); records 1-0..1 prescriptions (qua record_id); drugs được nhúng vào prescriptions.items (drugId, drugName). access_logs ghi truy cập theo patient_id.

| Collection | Trường | Kiểu | Khóa / chỉ mục | Mô tả |
|---|---|---|---|---|
| appts | appointment_id | string | Duy nhất | Bản sao lịch hẹn từ sự kiện, dùng kiểm tra quyền xem hồ sơ |
| appts | patient_id, doctor_id | string | Chỉ mục (doctor_id, patient_id) | Hai bên của lịch hẹn |
| appts | patient_name, doctor_name | string |  | Tên hiển thị |
| appts | date, start | string |  | Ngày giờ khám |
| appts | status | string |  | Trạng thái lịch gần nhất (confirmed, in_progress, completed...) |
| records | id | string | PK, duy nhất | Mã bệnh án |
| records | appointment_id | string | Duy nhất | Mỗi lịch chỉ một bệnh án |
| records | patient_id, doctor_id | string | Chỉ mục patient_id | Bệnh nhân và bác sĩ khám |
| records | symptoms, diagnosis | string |  | Triệu chứng, chẩn đoán (tối đa 2000 ký tự) |
| records | notes | string |  | Ghi chú (tối đa 4000 ký tự) |
| records | fhir | object |  | Tài nguyên FHIR Encounter (và MedicationRequest nếu có đơn) |
| records | created_at | string (ISO) |  | Thời điểm ghi |
| drugs | id | int | PK, duy nhất | Mã thuốc trong danh mục |
| drugs | name, unit | string |  | Tên thuốc và đơn vị |
| prescriptions | id | string | PK, duy nhất | Mã đơn |
| prescriptions | code | string | Duy nhất | Mã đơn dạng RX-XXXXXX để mang đến nhà thuốc |
| prescriptions | record_id | string | Chỉ mục, FK records.id | Bệnh án chứa đơn |
| prescriptions | appointment_id | string |  | Lịch hẹn liên quan |
| prescriptions | patient_id, doctor_id | string | Chỉ mục patient_id | Bệnh nhân và bác sĩ kê đơn |
| prescriptions | status | string |  | ISSUED hoặc COLLECTED |
| prescriptions | items | array |  | Danh sách { drugId, drugName, dosage, quantity }, tối đa 20 dòng |
| prescriptions | created_at, collected_at | string (ISO) |  | Thời điểm kê và thời điểm nhận thuốc |
| access_logs | patient_id | string | Chỉ mục | Bệnh nhân có hồ sơ bị truy cập |
| access_logs | actor_id, actor_name | string |  | Người xem hoặc ghi |
| access_logs | action | string |  | VIEW_RECORDS hoặc WRITE_RECORD |
| access_logs | at | string (ISO) |  | Thời điểm |
| outbox | id | string | PK, duy nhất | Bằng id của sự kiện (msg.id), nên ghi trùng bị từ chối |
| outbox | seq | long | Chỉ mục (sent, seq) | Số tăng dần trong tiến trình, giữ đúng thứ tự gửi |
| outbox | sent | bool | Chỉ mục (sent, seq) | false = chưa được RabbitMQ xác nhận; true = đã gửi |
| outbox | attempts | int |  | Số lần gửi lỗi |
| outbox | created_at | string (ISO) |  | Thời điểm ghi vào outbox |
| outbox | sent_at | string (ISO) |  | Thời điểm được xác nhận; bản ghi đã gửi cũ hơn 1 ngày bị dọn mỗi giờ |
| outbox | msg | object |  | Nội dung sự kiện { id, type, at, data } trong records_db |

## 5. ERD Tele (tele_db)

![ERD Tele (tele_db)](diagrams/er_tele.png)

Tele có sessions và outbox, không có quan hệ khóa ngoại trong database (appointment_id, patient_id, doctor_id là tham chiếu logic).

## 6. ERD Notify (notify_db)

![ERD Notify (notify_db)](diagrams/er_notify.png)

Notify: users 1-n notifications; reminders gắn lịch hẹn qua appointment_id (tham chiếu logic sang Scheduling, không có khóa ngoại). Collection `users` ở đây là bản sao tối thiểu (email, họ tên) từ sự kiện, khác với `users` của identity_db.

| Collection | Trường | Kiểu | Khóa / chỉ mục | Mô tả |
|---|---|---|---|---|
| sessions (tele_db) | appointment_id | string | Duy nhất | Lịch hẹn của phòng khám (Scheduling) |
| sessions (tele_db) | room | string |  | Tên phòng Jitsi dạng sina-clinic-<uuid> |
| sessions (tele_db) | patient_id, doctor_id | string |  | Hai người được phép vào phòng |
| sessions (tele_db) | date, start | string |  | Ngày giờ hẹn, dùng phát hiện vắng mặt sau 15 phút |
| sessions (tele_db) | status | string | Chỉ mục | SCHEDULED, LIVE, ENDED, MISSED, CANCELLED |
| sessions (tele_db) | doctor_joined_at, patient_joined_at | string / null |  | Lúc mỗi bên vào phòng; cả hai có giá trị thì LIVE |
| users (notify_db) | id | string | PK, duy nhất | Mã người dùng (bản sao từ sự kiện) |
| users (notify_db) | email, full_name | string |  | Địa chỉ gửi thư và tên người nhận |
| notifications | id | string | PK, duy nhất | Mã thông báo |
| notifications | user_id | string | Chỉ mục (user_id, created_at giảm dần), FK users.id | Người nhận |
| notifications | event_type | string |  | Loại sự kiện gốc |
| notifications | title, body | string |  | Tiêu đề và nội dung. Với thư OTP, body chỉ lưu câu thông báo đã gửi mã, không lưu mã |
| notifications | channel | string |  | email |
| notifications | status | string |  | PENDING, SENT, FAILED, SKIPPED (người nhận chưa có email) |
| notifications | retry_count | int |  | Số lần gửi email lại, tối đa 3 |
| notifications | read | bool |  | Đã đọc trong ứng dụng |
| notifications | inapp | bool |  | false với thư không hiện trong ứng dụng (OTP) |
| notifications | created_at | string (ISO) |  | Thời điểm tạo |
| reminders | appointment_id | string | Duy nhất | Lịch cần nhắc |
| reminders | patient_id, doctor_id, doctor_name | string |  | Người nhận nhắc và tên bác sĩ |
| reminders | date, start | string |  | Ngày giờ khám |
| reminders | sent24, sent1 | bool |  | Đã nhắc trước 24 giờ, 1 giờ chưa |
| reminders | active | bool | Chỉ mục | false khi lịch bị hủy hoặc đã xong |
| outbox (tele_db, notify_db) | id | string | PK, duy nhất | Bằng id của sự kiện (msg.id), nên ghi trùng bị từ chối |
| outbox (tele_db, notify_db) | seq | long | Chỉ mục (sent, seq) | Số tăng dần trong tiến trình, giữ đúng thứ tự gửi |
| outbox (tele_db, notify_db) | sent | bool | Chỉ mục (sent, seq) | false = chưa được RabbitMQ xác nhận; true = đã gửi |
| outbox (tele_db, notify_db) | attempts | int |  | Số lần gửi lỗi |
| outbox (tele_db, notify_db) | created_at | string (ISO) |  | Thời điểm ghi vào outbox |
| outbox (tele_db, notify_db) | sent_at | string (ISO) |  | Thời điểm được xác nhận; bản ghi đã gửi cũ hơn 1 ngày bị dọn mỗi giờ |
| outbox (tele_db, notify_db) | msg | object |  | Nội dung sự kiện { id, type, at, data } trong tele_db hoặc notify_db |

