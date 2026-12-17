# QR đăng ký KOC → mã giảm giá

Khách quét QR → điền form → nhận ngay mã giảm giá (VD `VHUB-K7M3QP`).
Nhân viên vào `/admin` để kiểm tra mã và đánh dấu đã dùng.

## Chạy thử trên máy

```bash
npm install
copy .env.example .env    # rồi mở .env, đặt ADMIN_PASSWORD
npm start
```

- Form khách: http://localhost:3000/
- Trang quản lý: http://localhost:3000/admin

Cần Node.js 22.13 trở lên.

## Database (Supabase)

Dữ liệu lưu trên Supabase Postgres, trong 2 bảng `koc_settings` và `koc_submissions`. Server tự tạo bảng khi khởi động lần đầu.

- Đặt `DATABASE_URL` trong `.env` bằng connection string **Session pooler** (Supabase → Project Settings → Database). Địa chỉ trực tiếp `db.<ref>.supabase.co` chỉ có IPv6, nhiều mạng không kết nối được.
- 2 bảng đã bật RLS mà không có policy, nên API public của Supabase (anon key) không đọc được dữ liệu khách. Chỉ server (kết nối bằng user `postgres`) truy cập được.
- Xem dữ liệu trực tiếp: Supabase → Table Editor → `koc_submissions`.

## Trang quản lý (/admin)

| Tab | Dùng để |
|---|---|
| **Kiểm tra mã** | Gõ mã (hoa/thường, có hay không có dấu gạch đều được) hoặc số điện thoại → xem còn hiệu lực / đã dùng / hết hạn → bấm **Xác nhận đã dùng** (có ô ghi số hóa đơn). Mã đã dùng không dùng lại được. Bấm nhầm thì có nút hoàn tác. |
| **Danh sách** | Thống kê, lọc, xem toàn bộ KOC đã đăng ký, **tải file CSV** mở bằng Excel. |
| **Sửa form** | Sửa tiêu đề, mô tả; thêm / xóa / đổi thứ tự trường; đổi ưu đãi, tiền tố mã, hạn dùng; chọn trường chống trùng (mặc định: mỗi SĐT 1 mã); tắt nhận đăng ký khi hết chương trình. |
| **Mã QR** | Xem và tải ảnh QR (PNG 1024px) để in. |

Sửa ưu đãi / hạn dùng chỉ áp dụng cho mã tạo sau đó. Xóa một trường khỏi form không mất dữ liệu đã thu.

## Deploy lên Vercel

Repo đã cấu hình sẵn cho Vercel (`vercel.json` + `api/index.js`): file tĩnh trong `public/` do Vercel phục vụ, còn `/api/*` chạy trong một Serverless Function.

1. Vào https://vercel.com/new → **Import** repo GitHub này. Framework Preset để **Other**, không cần Build Command.
2. **Environment Variables** (Production), thêm:

   | Tên | Giá trị |
   |---|---|
   | `DATABASE_URL` | Connection string **Transaction pooler** của Supabase (cổng **6543**): `postgresql://postgres.<ref>:<mat-khau>@aws-1-<region>.pooler.supabase.com:6543/postgres` |
   | `ADMIN_PASSWORD` | Mật khẩu trang admin |
   | `SESSION_SECRET` | Chuỗi ngẫu nhiên dài (bắt buộc, nếu thiếu admin bị đăng xuất liên tục) |
   | `PUBLIC_URL` | Tên miền chính thức, VD `https://qrcode-xxx.vercel.app` hoặc tên miền riêng |

3. **Deploy**. Mỗi lần `git push` lên `main`, Vercel tự deploy lại.
4. Mở `https://<ten-mien>/admin` → **Mã QR** → tải ảnh. Kiểm tra QR trỏ đúng tên miền rồi mới in.

Đổi biến môi trường xong phải **Redeploy** thì mới có hiệu lực.

**Sao lưu:** Supabase có backup tự động (gói trả phí), hoặc tải CSV định kỳ ở tab Danh sách.
