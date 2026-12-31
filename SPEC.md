# Bún Editor (ge) — Đặc tả chức năng

Editor cá nhân, nhẹ, tối ưu cho quy trình làm việc cùng AI CLI (Claude Code) trên Windows.
Ngôn ngữ chính: TypeScript (React + NestJS), TSX, JSON, HTML, `.env`.

## 0. Kiến trúc

| Thành phần | Công nghệ |
|---|---|
| Khung app | **Tauri 2** (backend Rust, WebView2 trên Windows) |
| Giao diện | TypeScript + Vite (không dùng framework UI nặng) |
| Editor | **Monaco** |
| Terminal | `xterm.js` (frontend) + `portable-pty` (Rust, ConPTY) |
| Theo dõi file | `notify` (Rust), có debounce |
| Tìm tên file | `ignore` (tôn trọng `.gitignore`) + `nucleo` (fuzzy) |
| Tìm nội dung | `grep-searcher` + `grep-regex` (thư viện của ripgrep) |
| LSP | Rust khởi chạy language server qua stdio, chuyển JSON-RPC qua Tauri IPC; client LSP mỏng tự viết trong frontend, nối vào provider của Monaco |
| Git | Gọi `git status --porcelain=v2 -z` (dùng git đã cài trên máy) |

Yêu cầu môi trường: Rust (stable, MSVC toolchain), Node.js, Git, WebView2 (có sẵn trên Windows 11).

## 1. Chức năng

### A. Workspace
- A1. Mở thư mục làm project; danh sách project gần đây.
- A2. Khôi phục trạng thái khi mở lại: tab đang mở, vị trí con trỏ / cuộn của từng tab, kích thước panel, terminal đang mở (mở shell mới ở đúng thư mục cũ khi project được chọn lần đầu; không khôi phục tiến trình). Lưu khi đổi tab/terminal, khi rời cửa sổ và khi đóng app.
- A3. Giao diện kiểu WebStorm (New UI, theme Dark / Light): cửa sổ không dùng thanh tiêu đề của Windows; thanh công cụ chính tự vẽ gồm icon, ô project (chữ cái màu + tên, bấm để chuyển project / thêm project), ô nhánh Git (↓/↑, bấm mở menu nhánh) và nút thu nhỏ / phóng to–khôi phục / đóng. Kéo thanh để di chuyển, nhấn đúp để phóng to; nút đóng vẫn qua hộp hỏi lưu file. Tool window stripe nút bo góc, header chữ thường, vùng chọn bo góc, tab editor gạch chân xanh, status bar xám, màu code / terminal theo WebStorm.

### B. Cây thư mục
- B1. Lazy-load thư mục con; ẩn file theo `.gitignore` (có nút bật/tắt hiện file ẩn).
- B2. Tạo file/thư mục, đổi tên, xoá (vào Recycle Bin), kéo thả để di chuyển. Ctrl+C / Ctrl+V chép file / thư mục (kể cả sang project khác, và hai chiều với Windows Explorer; Ctrl+X ở Explorer cũng chỉ chép): dán vào thư mục đang chọn hoặc thư mục chứa file đang chọn, trùng tên thì hỏi tên mới (gợi ý `tên-copy.ts`), không ghi đè.
- B2b. **Mở trong File Explorer** (menu chuột phải của cây, tiêu đề project, worktree, tab file, editor, file trong tab Commit / Git Log): thư mục thì mở ra, file thì mở thư mục chứa và chọn sẵn file; file không còn trên đĩa thì báo lỗi.
- B3. Tự cập nhật khi file trên đĩa thay đổi (AI sửa/tạo/xoá file).
- B4. **Trạng thái Git trên cây**: màu + ký hiệu cho file đã sửa (M), mới (U/A), xoá (D), xung đột (C); thư mục cha được tô khi có file con thay đổi. Cập nhật theo sự kiện file (debounce) và khi focus lại cửa sổ.
- B5. ~~Tab xem trước~~ — bỏ: click chỉ chọn, nhấn đúp / F4 / Enter mới mở file (AI là chính). Cây điều hướng được bằng bàn phím (mũi tên, Home/End, Enter/F4).

- B6. **Chọn file đang mở**: nút hình bia trên header cây thư mục (hoặc Alt+F1) mở các thư mục cha, chọn và cuộn tới file đang mở trong editor, rồi focus cây; đang ở tab khác của sidebar thì Alt+F1 chuyển sang cây. File bị ẩn do `.gitignore` hoặc nằm ngoài project thì báo.

### C. Editor
- C1. Nhiều tab, đánh dấu chưa lưu, Ctrl+S, Ctrl+Shift+S (lưu tất cả), đóng tab hỏi lưu nếu chưa lưu. Chuột phải vào tab: đóng (tab này / các tab khác / bên trái / bên phải / tất cả), sao chép đường dẫn, chọn trên cây thư mục, xem diff (file có thay đổi), mở terminal tại thư mục, đổi tên, xoá.
- C1c. **Xem trước Markdown / ảnh**: file `.md` và `.svg` có nút chọn Code / Song song / Xem trước (Ctrl+Shift+V); ảnh local hiện ngay, ảnh trên mạng không tự tải (thành link), HTML được lọc bằng DOMPurify, link tương đối mở file trong editor. File ảnh (png, jpg, gif, webp…) mở thành tab xem ảnh, chỉ đọc.
- C1d. **Prettier / ESLint của project**: chỉ dùng bản cài trong `node_modules` của project, chạy bằng một tiến trình Node riêng (`src-tauri/src/nodetool.cjs`). Ctrl+Alt+L định dạng bằng Prettier nếu project có cấu hình Prettier, không thì dùng bộ định dạng có sẵn; format on save cũng vậy. ESLint gạch chân khi mở / sửa file, có lệnh "ESLint: sửa mọi lỗi tự sửa được" (menu chuột phải). Lưu ý: ESLint / Prettier chạy file cấu hình của project (là code) — tắt bằng `tools.eslint` / `tools.prettier`.
- C1e. **Local History**: tự lưu bản cũ của file vào một kho Git riêng ở `%LOCALAPPDATA%\dev.ge.editor\history\` (không đụng `.git` của project; cả project không dùng Git). Lưu lúc mở project, sau khi file đổi, và trước / sau mỗi lượt Claude. Bỏ qua file trong `.gitignore` và file > 5 MB; giữ `history.days` ngày. Chuột phải file (cây / editor) → Local History: xem diff từng bản, lấy lại nội dung; chuột phải project → "Khôi phục file đã xoá…".
- C1b. **Tự động lưu**: lưu sau khi ngừng sửa `editor.autoSaveDelay` ms (mặc định 1000; 0 = tắt), lưu ngay khi rời editor / rời cửa sổ; đóng tab / thoát app thì lưu luôn không hỏi. Tự động lưu không format (format on save chỉ khi Ctrl+S). Trước khi tự lưu đọc lại file trên đĩa: nếu đã bị sửa bên ngoài (AI) thì không ghi đè mà hiện hộp thoại C4; file đã bị xoá thì không tự tạo lại. `settings.json` không tự động lưu.
- C2. Tô màu cú pháp: TS, TSX, JS, JSX, JSON/JSONC, HTML, CSS/SCSS, Markdown, YAML, `.env` (tokenizer riêng: key, value, comment).
- C3. Multi-cursor, undo/redo, tìm/thay trong file, đi đến dòng (Ctrl+G), minimap, word wrap bật/tắt.
- C4. **Tự tải lại khi file bị sửa bên ngoài**; nếu đang có thay đổi chưa lưu thì hiện thông báo cho chọn: giữ bản của mình / tải bản trên đĩa.
- C5. Giữ nguyên encoding UTF-8 (có/không BOM) và kiểu xuống dòng CRLF/LF; hiển thị trên status bar.
- C6. Status bar: đường dẫn đầy đủ của file đang mở (chưa mở file thì là thư mục project; thiếu chỗ thì rút gọn phần đầu), dòng/cột, ngôn ngữ, encoding, EOL, nhánh git hiện tại.

### D. Tìm kiếm
- D1. **Go to File (Ctrl+Shift+N / Shift Shift)**: tìm file theo tên (fuzzy, camelHumps), bỏ qua file trong `.gitignore`; gõ `a/b` để khớp theo đường dẫn, thêm `:dòng` để nhảy tới dòng. Query rỗng hiện file mở gần đây. **Recent Files (Ctrl+E)**, chọn sẵn file trước đó.
- D2. **Ctrl+Shift+F**: tìm nội dung toàn project (backend dùng thư viện của ripgrep, `src-tauri/src/search.rs`: tôn trọng `.gitignore`, bỏ file nhị phân / file > 8 MB, dừng ở 20.000 dòng khớp; kết quả gửi dần theo đợt ~80 ms, gõ tiếp là huỷ lần tìm cũ). Nút Aa / nguyên từ / regex (Alt+C / Alt+W / Alt+X); ô mẫu file `*.ts, !*.spec.ts`; kết quả nhóm theo file, khung xem trước Monaco tô chỗ khớp; Enter / nhấn đúp mở file và chọn chỗ khớp. Chữ đang chọn trong editor được điền sẵn.
- D4. **Go to Symbol (Ctrl+Alt+Shift+N)**: tìm hàm / class / biến toàn project qua `workspace/symbol` của server TS.
- D3. **Ctrl+Shift+R**: thay thế trên nhiều file, xem trước ngay trong danh sách (cũ gạch đỏ → mới xanh; regex hỗ trợ `$1`). Delete trên một dòng / file để loại trừ. Thay thế: file đang mở thì sửa trong model (Ctrl+Z được) rồi lưu; file chưa mở thì ghi thẳng (giữ BOM, CRLF/LF). Có hộp thoại xác nhận số chỗ / số file.

### E. Terminal
- E1. PTY thật, hỗ trợ đầy đủ TUI (màu, phím tắt, resize) để chạy `claude` đúng cách.
- E2. Nhiều tab terminal; shell mặc định cấu hình được (PowerShell 7 / Git Bash / cmd).
- E3. Mở terminal tại thư mục đang chọn trên cây.
- E4. Nút / phím tắt "Mở Claude Code" tại gốc project.
- E5. Panel terminal rộng hết cỡ (nằm dưới cả sidebar lẫn vùng chính), ẩn/hiện bằng Ctrl+\` / Alt+F12 hoặc nút terminal ở đáy thanh activity (sáng khi đang hiện); có thể phóng to toàn panel.
- E6. Ctrl+click đường dẫn trong terminal để mở file: `file:dòng[:cột]`, `file(dòng,cột)` (kiểu tsc), tương đối với thư mục của terminal hoặc tuyệt đối. Chỉ gạch chân khi file tồn tại. Ctrl+click URL `http(s)://` thì mở trình duyệt.
- E7. **Tìm trong terminal**: Ctrl+F (khung AI: Ctrl+Shift+F, vì Ctrl+F thuộc về TUI), Enter / Shift+Enter kế tiếp / trước, có bộ đếm; Esc đóng.
- E8. **Chạy script `package.json`**: ô script + nút chạy / dừng trên thanh tiêu đề. Alt+Shift+F10 chọn script (gồm cả package con), Shift+F10 chạy lại, Ctrl+F2 dừng. Nhận npm / pnpm / yarn / bun theo lockfile; chạy trong tab terminal, chạy lại thì dùng lại tab cũ.

### F. LSP (Language Server)
- F1. TypeScript/JavaScript/TSX/JSX: **TypeScript 7 native** (`tsc --lsp --stdio`, bản Go — nhanh, ít RAM, không cần Node). Ưu tiên bản TS 7 trong `node_modules` của project, nếu không có thì dùng bản đi kèm app. Client là `MonacoLspClient` của Monaco, đặt sau một bộ định tuyến (`src/lsp.ts`) để mỗi project có server riêng; JSON/CSS/HTML không bị gửi sang server TS.
- F2. Tính năng (phím WebStorm): autocomplete, hover / Ctrl+Q, Ctrl+B (định nghĩa, mở được file chưa mở), Alt+F7 (chỗ dùng), **F2 đổi tên** (sửa cả khai báo ở file khác, mở các file bị sửa thành tab để Ctrl+S lưu), Ctrl+P (tham số), báo lỗi khi gõ và khi file khác đổi trên đĩa, Alt+Enter (sửa nhanh, ví dụ thêm import), Ctrl+Alt+O (organize imports), Ctrl+Alt+L (format), Ctrl+W theo cú pháp.
- F3. JSON, HTML, CSS: dùng language service có sẵn của Monaco. JSON có schema **đóng gói sẵn** (không cần mạng, `src/schemas/`) cho `package.json`, `tsconfig*.json`, `nest-cli.json`, `.prettierrc`.
- F4. Server LSP chạy một lần cho mỗi project (khởi động khi mở file TS/JS đầu tiên), tự khởi động lại nếu bị crash (tối đa 3 lần/phút). Ô "TS" trên status bar: trạng thái, bấm để khởi động lại.
- F5. Problems: số lỗi/cảnh báo trên status bar; Alt+6 (hoặc bấm vào) mở danh sách lỗi của các file đang mở, chọn để nhảy tới.

### H. Làm việc theo cấp project
- H1. Mở nhiều project cùng lúc; sidebar liệt kê từng project. Chỉ project đang chọn được mở ra, các project khác tự thu gọn (accordion).
- H2. Chọn project (click tiêu đề, hoặc file / phiên agent thuộc project đó) -> khung AI, tab file và terminal chuyển sang của project đó. Phiên AI / terminal của project khác vẫn chạy ngầm.
- H3. Chọn lại project -> hiện lại đúng các tab, tab đang active, vị trí con trỏ. Danh sách tab được lưu, mở lại app vẫn còn.
- H4. Tiêu đề project hiện số file chưa lưu và số phiên agent đang chạy.
- H5. Thanh activity bên trái chuyển chế độ sidebar: **Tệp** (Ctrl+Shift+E) / **Agent** (Ctrl+Shift+A).

### I. Agent session (Claude Code)
- I0. **Phiên AI là khu vực chính**; mỗi project có một khung AI hiển thị một phiên. Vùng chính xếp chồng: hàng tab file (chỉ hiện khi có file mở) → thanh AI (bấm để về khung AI — Ctrl+1) → nội dung là khung AI *hoặc* editor, chiếm toàn bộ vùng. Editor file là phụ: chỉ mở khi nhấn đúp file trên cây; đóng hết file thì tự về khung AI. Mỗi project nhớ đang xem AI hay editor. Terminal thường ở panel dưới (Ctrl+`).
- I1. Chế độ Agent liệt kê phiên Claude Code của từng project, đọc từ `~/.claude/projects/<đường dẫn mã hoá>/*.jsonl`; tiêu đề lấy từ tên đặt tay / tiêu đề AI / prompt đầu tiên; sắp xếp theo thời gian.
- I2. Click phiên -> đưa phiên lên khung AI (chạy `claude --resume <id>` nếu chưa chạy). Phiên đang chạy có chấm xanh, phiên đang hiển thị được tô nền.
- I3. "Phiên Claude mới" -> `claude --session-id <uuid>` để biết trước id, gắn terminal với phiên ngay từ đầu.
- I4. Danh sách phiên của project đang chọn tự làm mới mỗi 5 giây.
- I5. Khi project chưa có phiên hiển thị: khung AI gợi ý "Phiên mới", "Tiếp tục phiên gần nhất" và danh sách phiên gần đây.
- I6. **Trạng thái phiên**: đang chạy / chờ bạn trả lời / đã xong, hiện trên thanh AI, danh sách phiên và huy hiệu ở thanh bên trái. Lấy từ hook của Claude Code: app mở server HTTP chỉ nghe `127.0.0.1` (cổng ngẫu nhiên, có token) và truyền file settings tạm bằng `claude --settings`, không sửa `~/.claude/settings.json`. Khi cửa sổ không được focus thì hiện thông báo Windows (`claude.notifications`).
- I7. **Gửi ngữ cảnh cho Claude (Alt+K)**: chèn `@đường/dẫn#L5-6` vào ô nhập của phiên đang hiển thị (chưa có phiên thì mở phiên mới), không tự gửi. Dùng được từ editor (vùng chọn), cây thư mục, tab Commit, màn hình so sánh, Problems (Alt+K một lỗi, Alt+Shift+K tất cả). Nếu Claude đang hỏi tin cậy thư mục thì chờ trả lời xong mới chèn.
- I8. **Thay đổi theo lượt AI (Alt+3)**: mỗi prompt là một lượt; xem các file đổi, diff trước ↔ sau, hoàn tác từng đoạn / cả file / cả lượt (file mới tạo vào Thùng rác). Tính theo khoảng thời gian của lượt nên gồm cả phần sửa tay hoặc của phiên khác chạy cùng lúc. Dựa trên Local History (C1e).
- I9. **Phiên trong worktree riêng**: tạo nhánh + worktree ở `<repo>-worktrees/<tên>`, tuỳ chọn chép các file `.env*`, chạy Claude trong đó. Worktree hiện dưới danh sách phiên; xoá worktree thì giữ nhánh, còn thay đổi chưa commit thì hỏi lại.
- I10. **Tìm trong phiên cũ**: Ctrl+F ở danh sách phiên, tìm nội dung tin nhắn của mọi project đang mở; Enter để tiếp tục phiên.

### J. Git: Commit / Push (kiểu WebStorm)
- J1. Tab **Commit** trên thanh bên trái (cùng cấp Tệp / Agent; Alt+0 hoặc Ctrl+K). Hiện project + nhánh; danh sách file thay đổi chia nhóm **Changes** (mặc định được tick) và **Unversioned Files** (mặc định không tick), có checkbox từng file / cả nhóm; nhấn đúp hoặc Enter để mở file, Space để tick. Số file thay đổi hiện trên nút ở thanh bên trái.
- J2. Ô commit message, checkbox **Skip Husky** (`--no-verify` + `HUSKY=0`, nhớ giữa các lần), nút **Commit** (Ctrl+Enter) và **Commit & Push…** (Ctrl+Alt+K). Chỉ commit các file được tick (`git add` cho file mới rồi `git commit -- <file>`); file khác, kể cả phần đã stage, giữ nguyên. Lưu các file đang sửa trước khi commit. Hook lỗi thì hiện output, giữ lại message.
- J3. Hộp thoại **Push** (Ctrl+Shift+K): `nhánh → remote : nhánh đích` (đổi được remote / tên nhánh, nhãn New khi nhánh chưa có trên remote → push kèm `--set-upstream`), danh sách commit chưa push, file của commit đang chọn; tuỳ chọn Force push (`--force-with-lease`) và Skip Husky. Lỗi push hiện ngay trong hộp thoại.
- J4. **Vạch màu ở lề editor** so với HEAD (cả khi chưa lưu): xanh lá = dòng thêm, xanh dương = dòng sửa, tam giác xám = chỗ bị xoá; có cả trên thanh cuộn. File chưa theo dõi không tô; file mới đã `git add` tô xanh cả file.
- J5. **Bấm vào vạch màu** → khung xem nhanh ngay dưới đoạn thay đổi: nội dung cũ ở HEAD (tô màu cú pháp), nút ↑/↓ (đoạn trước / sau), **Rollback** (trả đoạn về như HEAD, Ctrl+Z để làm lại), **Show Diff**, chép nội dung cũ; Esc đóng. Phím: Ctrl+Alt+Shift+↓/↑ (thay đổi kế tiếp / trước), Ctrl+Alt+Z (Rollback đoạn tại con trỏ).
- J6. **Màn hình so sánh** kiểu WebStorm: HEAD ↔ bản hiện tại, hai editor riêng không chèn dòng trống, cột giữa vẽ dải cong nối đoạn trái ↔ phải; màu theo loại (sửa = xanh dương cả hai bên, thêm = xanh lá, xoá = xám, chữ khác trong dòng tô đậm), vạch màu ở lề và thanh cuộn; cuộn hai bên đồng bộ theo đoạn. Kiểu xem Side-by-side / Unified, tuỳ chọn bỏ qua khoảng trắng đầu/cuối dòng (nhớ lựa chọn); bộ đếm "i / N khác biệt". File đang mở thì cột phải là chính tab đó (sửa được, Ctrl+S lưu); file chưa mở thì đọc từ đĩa (chỉ đọc). Nút » ở cột giữa để hoàn tác từng đoạn; F7 / Shift+F7 nhảy giữa các khác biệt (quay vòng); F4 mở file; Esc đóng. Mở từ khung xem nhanh, hoặc từ tab Commit: nhấn đúp / Enter / Ctrl+D (F4 = mở file). Xử lý cả file đổi tên (so với đường dẫn cũ), file mới, file đã xoá.
- J1b. Chuột phải file trong tab Commit: Mở trong editor (F4), Show Diff (Ctrl+D), Đổi tên… (F2 — file mới được tick sẵn nếu file cũ đang tick, để commit thành đổi tên), Xoá (Delete, vào Thùng rác), Sao chép đường dẫn (Ctrl+Shift+C) / đường dẫn tương đối.
- J1c. **Chọn nhiều file** trong tab Commit: Shift+bấm (cả vùng), Ctrl+bấm (thêm / bớt), Shift+↑↓/Home/End, Ctrl+A. Xoá (Delete, hỏi một lần cho tất cả), Rollback, tick (Space), Gửi cho Claude, Sao chép đường dẫn áp dụng cho mọi file đang chọn; chuột phải có menu riêng. Vùng chọn khác với ô tick (tick = file sẽ commit) và được giữ theo file khi danh sách tự cập nhật.
- J7. **Nhánh**: trên header sidebar có nút Update Project (mọi chế độ) và Nhánh mới (tab Commit); bấm nhãn nhánh ở tiêu đề project trong Tệp / Agent sessions, ô nhánh trên thanh tiêu đề / thanh trạng thái → **popup nhánh** kiểu WebStorm: ô lọc (gõ ở đâu cũng vào ô lọc, tô phần khớp, mở mọi nhóm có kết quả), thao tác chung (Update Project, Nhánh mới, **Checkout / Merge…** — danh sách nhánh local: Checkout, Merge / Rebase vào nhánh hiện tại —, Push), rồi các nhóm thu gọn được (nhớ trạng thái) **Recent** (nhánh checkout gần đây, đọc từ reflog), **Local**, **Remote**. Chọn một nhánh (bấm, Enter hoặc →) mở menu con: **Checkout** (nhánh remote: chuyển sang / tạo nhánh local theo dõi nó), **New Branch from '<nhánh>'…**, **Update** (nhánh hiện tại: fetch + merge/rebase với upstream; nhánh khác: fast-forward không cần checkout), **Push…** (hộp thoại J3 cho đúng nhánh đó), **Rename…** (F2), **Delete** (phím Delete; nhánh chưa merge thì hỏi thêm rồi `branch -D`). ↑↓ / ←→ / Esc điều khiển bằng phím. Nhãn nhánh có ↓N (chậm so với remote) / ↑N (chưa push) theo lần fetch gần nhất. Hộp thoại Nhánh mới tự sửa tên: bỏ dấu tiếng Việt, khoảng trắng / ký tự cấm thành "-" (sửa khi xong mỗi từ, khi dán, khi rời ô — không phá bộ gõ).
  - **Nhánh mới…**: nhập tên (kiểm tra hợp lệ / trùng), chọn "Tạo từ" (nhánh hiện tại, nhánh local, nhánh remote — tạo từ remote thì tự theo dõi upstream), tuỳ chọn Checkout ngay (`git switch -c`; thay đổi chưa commit mang theo).
  - **Update Project…** (Ctrl+T): `git fetch --all --prune` rồi Merge hoặc Rebase nhánh hiện tại với upstream (`--autostash`, nhớ lựa chọn Merge/Rebase). Nhánh chưa có upstream thì chỉ fetch.
  - **Update nhánh / Checkout…**: danh sách nhánh local với upstream và ↓chậm / ↑chưa push (tự fetch khi mở). **Update** = nhánh hiện tại: merge/rebase với upstream; nhánh khác: fast-forward không cần checkout. **Merge vào nhánh hiện tại** (hoặc Rebase nhánh hiện tại lên) nhánh được chọn — dùng upstream mới fetch nếu có. **Checkout**.
  - Lưu file đang sửa trước mỗi thao tác; lỗi / xung đột hiện output của git.
  - Trong lúc chạy (fetch, update, merge, checkout, tạo nhánh, commit, push) thanh trạng thái hiện biểu tượng xoay + tên việc + số giây đã chạy.
- J8. **Git Log** (nút Git ở đáy thanh activity, trên nút terminal; Alt+9; Shift+Esc ẩn): dùng chung panel dưới với terminal (mỗi lúc một công cụ, cùng chiều cao / phóng to). Bên trái: graph nhánh (tách / nhập, chấm rỗng = HEAD), message kèm nhãn HEAD / nhánh local / remote / tag, tác giả, ngày, hash; lọc theo nhánh (tất cả, HEAD, từng nhánh local / remote); tải thêm khi cuộn (300 commit / lần); ↑↓ PgUp/PgDn Home/End, Ctrl+C sao chép hash. Bên phải: message đầy đủ, hash (bấm để sao chép), tác giả, ngày, parent (bấm để nhảy tới), danh sách file thay đổi (commit merge: so với parent đầu); nhấn đúp / Enter file → màn hình so sánh bản trước ↔ sau commit (chỉ đọc), chuột phải: mở bản hiện tại, sao chép đường dẫn. Tự tải lại khi HEAD / nhánh / ahead-behind thay đổi. Chuột phải commit: Cherry-pick, Revert, Reset nhánh hiện tại về đây (soft / mixed / hard), Nhánh mới từ commit này.
- J9. **Rollback file** (tab Commit, Ctrl+Alt+Z): trả file về như HEAD sau khi hỏi; chụp Local History trước.
- J10. **Amend** (checkbox cạnh Skip Husky; nạp message của commit cuối) và **Stash** (nút trên header: cất thay đổi kèm file mới, xem danh sách, Pop / Apply / Xoá).
- J11. **Giải quyết xung đột**: khi merge / rebase / cherry-pick / revert đang dở thì tab Commit hiện dải báo có Tiếp tục / Huỷ. Enter vào file xung đột mở màn hình 3 cột (của bạn | kết quả sửa được | của họ); phần không chồng nhau tự gộp (diff3, `src/merge3.ts`), mỗi xung đột chọn trái / phải / cả hai / bản gốc, Áp dụng thì ghi file và đánh dấu đã xong.
- J12. **Lịch sử Git của file** (theo cả đổi tên) và **blame** ở lề editor (bấm vào để mở commit trong Git Log): từ menu chuột phải của editor.

### G. Cài đặt
- G1. File `settings.json` trong thư mục cấu hình của app (`%APPDATA%\\dev.ge.editor\\`), JSON có chú thích, tự tạo với giá trị mặc định + giải thích từng khoá. **Ctrl+Alt+S** mở file; lưu (Ctrl+S) là áp dụng ngay; có schema (gợi ý khoá, báo khoá sai). Khoá: `theme` (dark/light — đổi cả giao diện, Monaco, terminal), `editor.fontFamily/fontSize/lineHeight/tabSize/insertSpaces/wordWrap/minimap/formatOnSave`, `terminal.fontFamily/fontSize/shell`, `claude.notifications`, `history.enabled/days`, `tools.eslint/prettier`. Format on save áp dụng cho file đang hiển thị.
- G2. Phím tắt theo keymap **WebStorm** (chỉ các phím cơ bản, xem mục 4). Không làm tuỳ chỉnh phím tắt.

## 2. Giai đoạn

| Giai đoạn | Nội dung | Mục tiêu dùng được |
|---|---|---|
| **M1: Khung** ✅ | Dựng Tauri + Monaco + xterm.js; A1, B1, B3, C1–C3, E1–E3 | Duyệt, sửa file, chạy Claude Code |
| **M1.5: Project & Agent** ✅ | H1–H5, I1–I4 | Nhiều project, quản lý phiên Claude |
| **M2: Làm việc hằng ngày** ✅ | B2, B4, B5, C4–C6, D1, E4, E5, G2 | Thay được VS Code cho việc thường ngày |
| **M3: LSP** ✅ | F1–F5 | Code TypeScript thoải mái |
| **M4: Hoàn thiện** ✅ | A2, D2, D3, E6, G1 | Bản đầy đủ |
| **M5: Git** ✅ | J1–J4 | Commit / push không cần rời editor |
| **M6: So sánh** ✅ | J5, J6 | Xem / hoàn tác thay đổi như WebStorm |
| **M7: Làm việc với AI** ✅ | C1e, I6–I10 | Gửi ngữ cảnh, theo dõi phiên, xem / hoàn tác theo lượt |
| **M8: Git nâng cao** ✅ | J9–J12 | Xử lý xung đột, amend, stash, blame trong app |
| **M9: Công cụ project** ✅ | C1c, C1d, D4, E7, E8 | Script, Prettier / ESLint, symbol, xem trước |

## 3. Ngoài phạm vi
- Stage từng đoạn, interactive rebase.
- Debugger, hệ thống extension, đồng bộ cài đặt, chỉnh sửa cộng tác.

## 4. Phím tắt (keymap WebStorm, phần cơ bản)

Tuỳ chỉnh của người dùng: **Ctrl+W = mở rộng lựa chọn, Ctrl+Shift+W = thu hẹp lựa chọn** (đóng tab là Ctrl+F4), **F2 = đổi tên**.

| Nhóm | Phím |
|---|---|
| Điều hướng | Ctrl+Shift+N / Shift Shift (Go to File), Ctrl+E (Recent Files), Ctrl+Tab · Alt+←/→ (chuyển tab), Alt+F1 (chọn file đang mở trên cây), Ctrl+G (tới dòng — mặc định Monaco) |
| Cửa sổ | Alt+1 (cây thư mục), Alt+2 (phiên Agent), Alt+F12 (terminal; Ctrl+` cũng được), Ctrl+Shift+T trong terminal (terminal mới), Shift+Esc (ẩn terminal), Esc trên sidebar (về vùng chính), Ctrl+1 / Ctrl+2 (khung AI / editor — riêng của ge) |
| Claude | Alt+K (gửi ngữ cảnh), Alt+Shift+K trong Problems (gửi mọi lỗi), Alt+3 (thay đổi theo lượt AI), Ctrl+F ở danh sách phiên (tìm trong phiên cũ), Ctrl+Shift+F trong khung AI (tìm trong khung) |
| Chạy | Alt+Shift+F10 (chọn script), Shift+F10 (chạy lại), Ctrl+F2 (dừng) |
| File | Ctrl+S (lưu tất cả), Ctrl+F4 (đóng tab); trên cây: Alt+Insert (mới), F2 / Shift+F6 (đổi tên), Delete (xoá vào Thùng rác), Ctrl+C / Ctrl+V (chép / dán file, thư mục), Ctrl+Shift+C (chép đường dẫn) |
| Sửa | Ctrl+W / Ctrl+Shift+W, Ctrl+D (nhân đôi), Ctrl+Y (xoá dòng), Ctrl+Shift+J (nối dòng), Ctrl+Shift+↑/↓ · Alt+Shift+↑/↓ (di chuyển dòng), Shift+Enter / Ctrl+Alt+Enter (dòng mới dưới / trên), Ctrl+/ · Ctrl+Shift+/ (comment), Ctrl+Shift+U (hoa/thường), Alt+J · Ctrl+Alt+Shift+J (đa con trỏ), Ctrl+Alt+L (định dạng), Ctrl+- / Ctrl+= (gập / mở) |
| Tìm | Ctrl+F, Ctrl+R (thay thế), F3 / Shift+F3; Ctrl+Shift+F / Ctrl+Shift+R (tìm / thay thế trong project) |
| Git | Alt+0 (tab Commit), Ctrl+K (commit — focus ô message), Ctrl+Enter trong ô message (Commit), Ctrl+Alt+K (Commit & Push), Ctrl+Shift+K (Push), Ctrl+T (Update Project), Alt+9 (Git Log), Ctrl+D trong tab Commit (diff), Ctrl+Alt+Shift+↓/↑ (thay đổi kế tiếp / trước), Ctrl+Alt+Z (Rollback đoạn trong editor / file trong tab Commit), F7 / Shift+F7 trong màn hình so sánh |
| Khác | Ctrl+Alt+S (mở settings.json), Ctrl+click đường dẫn / URL trong terminal, Ctrl+F trong terminal (tìm), Ctrl+Shift+V (xem trước Markdown) |
| Code (LSP) | Ctrl+Alt+Shift+N (tìm symbol), Ctrl+B (định nghĩa), Ctrl+Alt+B (implementation), Ctrl+Shift+B (kiểu), Ctrl+Shift+I (xem nhanh định nghĩa), Alt+F7 (chỗ dùng), Ctrl+Q (tài liệu), Ctrl+P (tham số), Ctrl+F12 (cấu trúc file), Alt+Enter (sửa nhanh), **F2** / Shift+F6 (đổi tên — cả trên cây thư mục), Ctrl+Alt+O (organize imports), F8 / Shift+F8 (lỗi kế tiếp / trước), Alt+6 (Problems), Ctrl+Shift+A (Find Action) |

