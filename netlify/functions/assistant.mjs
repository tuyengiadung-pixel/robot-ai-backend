// netlify/functions/assistant.mjs - v5 (Tối ưu tốc độ + 5 tính năng nâng cao cho ES3C28P & Web)
// Cải tiến: Warm cache RSS/Thời tiết (< 0.3s), Bản tin khởi hành 1 chạm, Hoàn thành/Xóa ghi chú, Tỷ giá & Tính nhanh, Chuẩn hóa văn bản TTS

export const config = {
  path: "/api/assistant"
};

// Warm in-memory cache (giữ giữa các lần gọi liên tiếp trên cùng instance Netlify)
const CACHE = {
  news: { ts: 0, data: [] },
  weather: new Map(),
  fx: { ts: 0, rateVnd: 0 }
};

export default async (req, context) => {
  const corsHeaders = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type"
  };

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  const getEnv = (name) => (typeof Netlify !== "undefined" && Netlify.env ? Netlify.env.get(name) : undefined) || process.env[name];

  const GROQ_API_KEY = getEnv("GROQ_API_KEY");
  const GEMINI_API_KEY = getEnv("GEMINI_API_KEY");
  const SUPABASE_URL = getEnv("SUPABASE_URL");
  const SUPABASE_KEY = getEnv("SUPABASE_ANON_KEY");
  const TELEGRAM_BOT_TOKEN = getEnv("TELEGRAM_BOT_TOKEN");
  const TELEGRAM_CHAT_ID = getEnv("TELEGRAM_CHAT_ID");

  // 1. GET: Kiểm tra trạng thái hoặc phát TTS tiếng Việt cho Web Simulator
  if (req.method === "GET") {
    const reqUrl = new URL(req.url);
    const ttsText = reqUrl.searchParams.get("tts");
    if (!ttsText) {
      return Response.json({ status: "ok", version: "s3-pro-v5" }, { status: 200, headers: corsHeaders });
    }

    const cleanText = sanitizeForTTS(ttsText).slice(0, 1000);
    if (GEMINI_API_KEY) {
      try {
        const ttsRes = await fetchWithTimeout(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-lite-tts:generateContent",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": GEMINI_API_KEY.trim()
            },
            body: JSON.stringify({
              contents: [{ parts: [{ text: cleanText }] }],
              generationConfig: {
                responseModalities: ["AUDIO"],
                speechConfig: {
                  voiceConfig: { prebuiltVoiceConfig: { voiceName: "Aoede" } }
                }
              }
            })
          },
          7000
        );
        const ttsJson = await ttsRes.json();
        const part = ttsJson?.candidates?.[0]?.content?.parts?.[0]?.inlineData;
        const b64 = part?.data;
        const mime = (part?.mimeType || "").toLowerCase();
        if (b64 && (mime.includes("wav") || mime.includes("mpeg") || mime.includes("mp3"))) {
          const bin = Buffer.from(b64, "base64");
          if (bin.length > 1000) {
            return new Response(bin, {
              status: 200,
              headers: { ...corsHeaders, "Content-Type": mime, "Cache-Control": "public, max-age=3600" }
            });
          }
        }
      } catch (e) {}
    }

    try {
      const ttsUrl = `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=vi&q=${encodeURIComponent(cleanText.slice(0, 200))}`;
      const audioRes = await fetchWithTimeout(ttsUrl, { headers: { "User-Agent": "Mozilla/5.0" } }, 3500);
      const buf = await audioRes.arrayBuffer();
      return new Response(buf, {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "audio/mpeg", "Cache-Control": "public, max-age=3600" }
      });
    } catch (e) {
      return Response.json({ error: e.message }, { status: 500, headers: corsHeaders });
    }
  }

  if (req.method !== "POST") {
    return Response.json({ error: "Method Not Allowed" }, { status: 405, headers: corsHeaders });
  }

  // 2. STT Groq Whisper cho Web Simulator: POST /api/assistant?stt=1
  const reqUrl = new URL(req.url);
  if (reqUrl.searchParams.get("stt") === "1") {
    if (!GROQ_API_KEY) {
      return Response.json({ error: "Chưa cấu hình GROQ_API_KEY." }, { status: 400, headers: corsHeaders });
    }
    try {
      const incomingForm = await req.formData();
      const audioFile = incomingForm.get("file");
      if (!audioFile) {
        return Response.json({ error: "Không nhận được file âm thanh." }, { status: 400, headers: corsHeaders });
      }
      const groqForm = new FormData();
      groqForm.append("file", audioFile, audioFile.name || "voice.mp4");
      groqForm.append("model", "whisper-large-v3-turbo");
      groqForm.append("language", "vi");

      const sttRes = await fetchWithTimeout("https://api.groq.com/openai/v1/audio/transcriptions", {
        method: "POST",
        headers: { "Authorization": `Bearer ${GROQ_API_KEY.trim()}` },
        body: groqForm
      }, 7500);
      const sttData = await sttRes.json();
      if (sttData.error) {
        return Response.json({ error: sttData.error.message }, { status: 500, headers: corsHeaders });
      }
      return Response.json({ text: (sttData.text || "").trim() }, { status: 200, headers: corsHeaders });
    } catch (e) {
      return Response.json({ error: "Lỗi nhận diện giọng nói: " + e.message }, { status: 500, headers: corsHeaders });
    }
  }

  const askAI = async (text, maxTokens = 260) => {
    const raw = await callAI({ groqKey: GROQ_API_KEY, geminiKey: GEMINI_API_KEY, text, maxTokens });
    return sanitizeForTTS(raw);
  };

  try {
    const body = await req.json().catch(() => ({}));
    const {
      prompt,
      mode = "car",
      location = "Dau Tieng, Binh Duong",
      drivingMinutes = 0,
      newsContext = []
    } = body;

    if (!prompt) {
      return Response.json({ error: "Thiếu nội dung câu lệnh (prompt)" }, { status: 400, headers: corsHeaders });
    }

    const lower = prompt.toLowerCase();
    let breakPrefix = "";
    if (mode === "car" && Number(drivingMinutes) >= 105) {
      breakPrefix = "Anh đã lái liên tục gần 2 tiếng rồi, nhớ nghỉ 5 phút cho tỉnh táo nhé. ";
    }

    const jsonReply = (payload, status = 200) => {
      if (payload.reply) payload.reply = sanitizeForTTS(payload.reply);
      return Response.json(payload, { status, headers: corsHeaders });
    };

    // === TÍNH NĂNG MỚI 1: BẢN TIN KHỞI HÀNH / CHÀO BUỔI SÁNG 1 CHẠM ===
    if (/(bản tin buổi sáng|chào buổi sáng|bắt đầu ngày mới|khởi hành thôi|tổng hợp buổi sáng|tóm tắt hôm nay)/.test(lower)) {
      const [weatherRes, newsRes, tasksRes] = await Promise.allSettled([
        fetchWeatherCached(location),
        fetchLatestNewsItems(2),
        sbSelect(SUPABASE_URL, SUPABASE_KEY, "tasks?status=eq.pending&order=created_at.desc&limit=3")
      ]);

      const parts = ["Chào anh Phong, chúc anh một ngày tốt lành."];
      if (weatherRes.status === "fulfilled" && weatherRes.value) {
        parts.push(weatherRes.value);
      }
      const tasks = tasksRes.status === "fulfilled" ? tasksRes.value : [];
      if (tasks.length > 0) {
        parts.push(`Anh có ${tasks.length} việc đang chờ: ${tasks.map((t, i) => `${i + 1}. ${t.title}`).join(", ")}.`);
      } else {
        parts.push("Hôm nay anh chưa có việc hẹn nào gấp.");
      }
      const news = newsRes.status === "fulfilled" ? newsRes.value : [];
      if (news.length > 0) {
        parts.push(`Hai tin mới nổi bật: Tin 1, ${news[0].title}. ${news[1] ? `Tin 2, ${news[1].title}.` : ""}`);
      }
      const reply = breakPrefix + parts.join(" ");
      logChat(SUPABASE_URL, SUPABASE_KEY, prompt, reply, "morning_briefing", mode).catch(() => {});
      return jsonReply({ intent: "morning_briefing", reply, newsList: news, audioAction: "speak" });
    }

    // === 1A. ĐỌC CHI TIẾT BẢN TIN CỤ THỂ ===
    const hasNewsIndex = /(tin\s*(số|thứ)?\s*[1-5]|số\s*[1-5]|tin\s*(đầu|cuối|một|hai|ba|bốn|tư|năm))/i.test(lower);
    const wantsDetail = (lower.includes("chi tiết") || lower.includes("kỹ hơn") || lower.includes("rõ hơn") || lower.includes("cụ thể") || lower.includes("đọc tin") || hasNewsIndex)
      && !/(xóa|hoàn thành|xong việc|ghi chú)/.test(lower);

    if (wantsDetail) {
      let activeNews = Array.isArray(newsContext) && newsContext.length > 0 ? newsContext : await fetchLatestNewsItems(4);
      if (activeNews.length === 0) {
        return jsonReply({ intent: "news_detail", reply: "Hiện chưa lấy được danh sách tin tức, anh thử lại sau ít phút nhé.", audioAction: "speak" });
      }
      const idx = detectNewsIndex(lower, activeNews);
      const target = activeNews[idx] || activeNews[0];
      const fullArticle = await fetchArticleBody(target.link);
      const sourceText = fullArticle || target.desc || target.title;

      const detailPrompt = `Bạn là phát thanh viên tin tức. Hãy đọc thông tin chi tiết bản tin sau trong 3 câu tiếng Việt mạch lạc, tự nhiên (dưới 320 ký tự, tuyệt đối không dùng ký tự markdown):
Tiêu đề: ${target.title}
Nội dung: ${sourceText}`;

      const reply = breakPrefix + await askAI(detailPrompt, 280);
      logChat(SUPABASE_URL, SUPABASE_KEY, prompt, reply, "news_detail", mode).catch(() => {});
      return jsonReply({ intent: "news_detail", reply, newsList: activeNews, audioAction: "speak" });
    }

    // === 1B. ĐIỂM TIN TỨC TRONG NGÀY (Có Warm Cache 2 phút -> < 0.3s) ===
    if (lower.includes("tin tức") || lower.includes("điểm tin") || lower.includes("báo mới") || lower.includes("thời sự")) {
      const items = await fetchLatestNewsItems(4);
      if (items.length === 0) {
        return jsonReply({ intent: "news", reply: "Nguồn tin báo điện tử đang bận, anh thử lại sau nhé.", audioAction: "speak" });
      }
      const directList = items.map((item, i) => `Tin ${i + 1}: ${item.title}.`).join(" ");
      const reply = `${breakPrefix}Điểm tin nhanh: ${directList} Anh muốn nghe chi tiết tin nào?`;
      logChat(SUPABASE_URL, SUPABASE_KEY, prompt, reply, "news", mode).catch(() => {});
      return jsonReply({ intent: "news", reply, newsList: items, audioAction: "speak" });
    }

    // === TÍNH NĂNG MỚI 2: HOÀN THÀNH / XÓA GHI CHÚ & VIỆC CẦN LÀM ===
    if (/(xong việc|hoàn thành việc|đánh dấu xong|xóa ghi chú|xóa nhắc nhở|xóa hết ghi chú|dọn ghi chú)/.test(lower)) {
      if (lower.includes("xóa hết ghi chú") || lower.includes("dọn ghi chú")) {
        const res = await sbRequest(SUPABASE_URL, SUPABASE_KEY, "voice_notes?id=gt.0", "DELETE");
        if (!res.ok) return jsonReply({ intent: "note_clear", reply: `Chưa xóa được ghi chú: ${res.error}`, audioAction: "speak" });
        return jsonReply({ intent: "note_clear", reply: "Đã dọn sạch toàn bộ ghi chú cũ trên hệ thống rồi anh.", audioAction: "speak" });
      }
      const tasks = await sbSelect(SUPABASE_URL, SUPABASE_KEY, "tasks?status=eq.pending&order=created_at.desc&limit=5");
      if (tasks.length === 0) {
        return jsonReply({ intent: "task_done", reply: "Hiện anh không còn việc nào đang chờ để đánh dấu hoàn thành.", audioAction: "speak" });
      }
      const idx = detectNumberIndex(lower, tasks.length);
      const target = tasks[idx] || tasks[0];
      const upd = await sbRequest(SUPABASE_URL, SUPABASE_KEY, `tasks?id=eq.${target.id}`, "PATCH", { status: "done" });
      if (!upd.ok) return jsonReply({ intent: "task_done", reply: `Không cập nhật được trạng thái: ${upd.error}`, audioAction: "speak" });
      return jsonReply({ intent: "task_done", reply: `Đã đánh dấu hoàn thành việc: ${target.title}.`, audioAction: "speak" });
    }

    // === 5A. ĐỌC LẠI GHI CHÚ, NHẮC NHỞ & VIỆC CẦN LÀM ===
    const asksRecall = /(nhắc lại|đọc lại|đọc ghi chú|xem ghi chú|kiểm tra ghi chú|ghi chú gì|có việc gì|lịch hôm nay|lịch họp|lịch hẹn|danh sách việc|việc cần làm hôm nay)/.test(lower)
      || (/(đọc|xem|kiểm tra|nhắc|liệt kê)/.test(lower) && /(ghi chú|nhắc nhở|lịch|việc|task)/.test(lower));

    if (asksRecall) {
      const [tasks, notes] = await Promise.all([
        sbSelect(SUPABASE_URL, SUPABASE_KEY, "tasks?status=eq.pending&order=created_at.desc&limit=5"),
        sbSelect(SUPABASE_URL, SUPABASE_KEY, "voice_notes?order=created_at.desc&limit=5")
      ]);
      const parts = [];
      if (tasks.length > 0) {
        parts.push("Việc và nhắc nhở: " + tasks.map((t, i) => `${i + 1}. ${t.title}`).join(". "));
      }
      if (notes.length > 0) {
        parts.push("Ghi chú đã lưu: " + notes.map((n, i) => `${i + 1}. ${n.content}`).join(". "));
      }
      if (parts.length === 0) {
        return jsonReply({ intent: "agenda", reply: "Hiện chưa có ghi chú hay nhắc nhở nào được lưu trên hệ thống.", audioAction: "speak" });
      }
      return jsonReply({ intent: "agenda", reply: parts.join(". ") + ".", audioAction: "speak" });
    }

    // === 5B. LƯU GHI CHÚ NHANH & VOICE-TO-TASK ===
    if (/(ghi chú|nhắc tôi|nhắc anh|đặt lịch|nhắc nhở|lưu lại|việc cần làm|thêm task)/.test(lower)) {
      const isTask = /(việc|task|nhắc|lịch|hẹn)/.test(lower);
      if (isTask) {
        const cleanTask = await askAI(`Trích xuất đúng tiêu đề việc cần làm hoặc lịch hẹn ngắn gọn từ câu sau (chỉ trả về tiêu đề): "${prompt}"`, 80);
        const saved = await sbInsert(SUPABASE_URL, SUPABASE_KEY, "tasks", { title: cleanTask.trim(), source: "voice", priority: "normal" });
        if (!saved.ok) {
          return jsonReply({ intent: "voice_to_task", reply: `Không lưu được vào Supabase: ${saved.error}`, audioAction: "speak" });
        }
        return jsonReply({ intent: "voice_to_task", reply: `Đã lưu nhắc nhở: ${cleanTask.trim()}`, audioAction: "speak" });
      } else {
        const cleanNote = prompt.replace(/^(ghi chú|lưu lại|ghi lại)\s*(giúp anh|giúp tôi|là|:)?\s*/i, "").trim() || prompt;
        const saved = await sbInsert(SUPABASE_URL, SUPABASE_KEY, "voice_notes", { content: cleanNote, category: mode });
        if (!saved.ok) {
          return jsonReply({ intent: "note", reply: `Không lưu được ghi chú vào Supabase: ${saved.error}`, audioAction: "speak" });
        }
        return jsonReply({ intent: "note", reply: `Đã lưu ghi chú: ${cleanNote}`, audioAction: "speak" });
      }
    }

    // === TÍNH NĂNG MỚI 3: TRA CỨU TỶ GIÁ USD/VND & TÍNH XĂNG / QUY ĐỔI NHANH ===
    if (/(tỷ giá|đô la|usd|đổi tiền|tính xăng|tiêu hao nhiên liệu|bao nhiêu lít)/.test(lower)) {
      if (/(tỷ giá|đô la|usd|đổi tiền)/.test(lower)) {
        const rate = await fetchUsdVndCached();
        const numMatch = prompt.replace(/,/g, "").match(/\d+(\.\d+)?/);
        if (rate > 0) {
          if (numMatch && lower.includes("đổi")) {
            const amount = Number(numMatch[0]);
            const vnd = Math.round(amount * rate).toLocaleString("vi-VN");
            return jsonReply({ intent: "fx_rate", reply: `${amount} đô la Mỹ hiện tương đương khoảng ${vnd} đồng, theo tỷ giá tham khảo ${Math.round(rate).toLocaleString("vi-VN")} đồng mỗi đô.`, audioAction: "speak" });
          }
          return jsonReply({ intent: "fx_rate", reply: `Tỷ giá tham khảo hiện tại là 1 đô la Mỹ bằng khoảng ${Math.round(rate).toLocaleString("vi-VN")} đồng Việt Nam.`, audioAction: "speak" });
        }
      }
      const reply = await askAI(`Bạn là trợ lý tính nhanh cho tài xế Việt Nam. Hãy tính chính xác và trả lời cực ngắn gọn trong 1 đến 2 câu (không markdown):\n${prompt}`, 180);
      return jsonReply({ intent: "quick_calc", reply: breakPrefix + reply, audioAction: "speak" });
    }

    // === 2. PHÁT NHẠC KÉP ===
    if (lower.includes("mở nhạc") || lower.includes("phát nhạc") || lower.includes("nghe nhạc") || lower.includes("mở bài")) {
      const tracks = await sbSelect(SUPABASE_URL, SUPABASE_KEY, "cloud_playlist?select=*&limit=1");
      if (tracks.length > 0 && !lower.includes("thẻ nhớ")) {
        return jsonReply({
          intent: "music_cloud",
          reply: breakPrefix + `Đang phát bài ${tracks[0].title} từ kho nhạc đám mây.`,
          streamUrl: tracks[0].stream_url,
          audioAction: "play_url"
        });
      }
      return jsonReply({
        intent: "music_offline",
        reply: breakPrefix + "Anh hãy dùng lệnh mở nhạc trong thẻ nhớ để phát trực tiếp file MP3 nhé.",
        audioAction: "play_sd"
      });
    }

    // === 3. GỬI TIN NHẮN TELEGRAM RẢNH TAY ===
    if (lower.includes("nhắn telegram") || lower.includes("gửi telegram") || lower.startsWith("nhắn cho")) {
      if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
        return jsonReply({
          intent: "telegram_send",
          reply: "Chức năng gửi Telegram chưa cấu hình TELEGRAM_BOT_TOKEN và TELEGRAM_CHAT_ID trên Netlify.",
          audioAction: "speak"
        });
      }
      const msgText = await askAI(`Chuyển câu lệnh sau thành 1 tin nhắn ngắn gọn, lịch sự để gửi Telegram (chỉ trả về nội dung tin nhắn): "${prompt}"`, 120);
      await fetchWithTimeout(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text: `🚗 [Robot AI]: ${msgText}` })
      }, 3000);
      const reply = `Đã gửi tin nhắn Telegram: ${msgText}`;
      logChat(SUPABASE_URL, SUPABASE_KEY, prompt, reply, "telegram_send", mode).catch(() => {});
      return jsonReply({ intent: "telegram_send", reply, audioAction: "speak", ledColor: "green" });
    }

    // === 4. ĐỌC THÔNG BÁO CÔNG VIỆC ===
    if (lower.includes("đọc thông báo") || lower.includes("có tin nhắn") || lower.includes("kiểm tra việc")) {
      const notifs = await sbSelect(SUPABASE_URL, SUPABASE_KEY, "notifications_queue?is_read=eq.false&order=created_at.desc&limit=5");
      if (notifs.length === 0) {
        return jsonReply({ intent: "notifications", reply: "Hiện không có thông báo công việc mới nào.", audioAction: "speak" });
      }
      const listText = notifs.map((n, i) => `${i + 1}. Từ ${n.source} (${n.sender || "Hệ thống"}): ${n.summary}`).join(" ");
      return jsonReply({ intent: "notifications", reply: `Anh có ${notifs.length} thông báo mới: ${listText}`, audioAction: "speak", ledColor: "blue" });
    }

    // === 6. CẢNH BÁO THỜI TIẾT THEO TUYẾN ĐƯỜNG (Có Warm Cache 5 phút) ===
    if (lower.includes("thời tiết") || lower.includes("trời mưa") || lower.includes("tuyến đường") || lower.includes("nắng")) {
      const targetCity = lower.includes("sài gòn") || lower.includes("hồ chí minh") ? "Ho Chi Minh City"
        : lower.includes("thủ dầu một") || lower.includes("bình dương") ? "Thu Dau Mot"
        : location;
      const wText = await fetchWeatherCached(targetCity);
      if (wText) {
        return jsonReply({ intent: "weather", reply: breakPrefix + wText, audioAction: "speak" });
      }
      return jsonReply({ intent: "weather", reply: "Dịch vụ thời tiết đang phản hồi chậm, anh thử hỏi lại sau giây lát nhé.", audioAction: "speak" });
    }

    // === 7. CHẾ ĐỘ "TÀI XẾ TỈNH TÁO" ===
    if (lower.includes("buồn ngủ") || lower.includes("tỉnh táo") || lower.includes("lái xe đêm")) {
      const reply = await askAI("Tài xế đang hơi buồn ngủ. Hãy nói 1 câu khích lệ tỉnh táo thật ngắn bằng tiếng Việt, rồi đố vui 1 câu đố mẹo ngắn (không markdown).", 180);
      return jsonReply({ intent: "awake_mode", reply, audioAction: "speak", ledColor: "red" });
    }

    // === 8. HỎI ĐÁP LUẬT GIAO THÔNG & XỬ LÝ LỖI XE ===
    if (lower.includes("luật") || lower.includes("phạt") || lower.includes("biển báo") || lower.includes("đèn báo") || lower.includes("check engine") || lower.includes("lỗi xe") || lower.includes("e46")) {
      const reply = await askAI(`Bạn là chuyên gia kỹ thuật ô tô và Luật giao thông đường bộ Việt Nam. Trả lời ngắn gọn, chính xác trong 2 câu tiếng Việt (không markdown):\n${prompt}`, 220);
      return jsonReply({ intent: "traffic_auto", reply: breakPrefix + reply, audioAction: "speak" });
    }

    // === 9. LUYỆN PHẢN XẠ NGOẠI NGỮ ===
    if (lower.includes("tiếng anh") || lower.includes("ngoại ngữ") || lower.includes("luyện nói")) {
      const reply = await askAI(`Hãy nói 1 câu tiếng Anh giao tiếp ngắn, kèm nghĩa tiếng Việt để tài xế nhắc lại (không markdown):\n${prompt}`, 180);
      return jsonReply({ intent: "language_practice", reply, audioAction: "speak" });
    }

    // === 10. POMODORO ===
    if (lower.includes("pomodoro") || lower.includes("tập trung") || lower.includes("đếm giờ")) {
      return jsonReply({
        intent: "pomodoro",
        durationMinutes: 25,
        reply: "Đã bật đồng hồ Pomodoro 25 phút tập trung. Chúc anh làm việc hiệu quả!",
        audioAction: "pomodoro_start",
        ledColor: "purple"
      });
    }

    // === 11. SÁCH NÓI ===
    if (lower.includes("đọc sách") || lower.includes("sách nói") || lower.includes("tài liệu")) {
      const books = await sbSelect(SUPABASE_URL, SUPABASE_KEY, "audiobooks?select=*&limit=1");
      if (books.length > 0) {
        const b = books[0];
        if (b.audio_url) {
          return jsonReply({ intent: "audiobook", reply: `Đang phát sách nói ${b.title}, ${b.chapter}.`, streamUrl: b.audio_url, audioAction: "play_url" });
        }
        return jsonReply({ intent: "audiobook", reply: `Đọc ${b.title}, ${b.chapter}: ${(b.content_text || "").slice(0, 350)}`, audioAction: "speak" });
      }
      return jsonReply({ intent: "audiobook", reply: "Kho sách nói trên Supabase hiện chưa có dữ liệu. Anh hãy thêm sách vào bảng audiobooks nhé.", audioAction: "speak" });
    }

    // === 12. KỂ CHUYỆN / PODCAST AI ===
    if (lower.includes("kể chuyện") || lower.includes("podcast")) {
      const reply = await askAI(`Hãy kể một câu chuyện ngắn tối đa 3 câu bằng tiếng Việt thật lôi cuốn về yêu cầu sau (không markdown):\n${prompt}`, 240);
      return jsonReply({ intent: "podcast", reply: breakPrefix + reply, audioAction: "speak" });
    }

    // === 13. TRÒ CHUYỆN AI THÔNG THƯỜNG ===
    const systemContext = mode === "car"
      ? "Bạn là trợ lý AI đồng hành trên xe hơi. Trả lời bằng tiếng Việt ngắn gọn tối đa 2 câu, tự nhiên, không markdown."
      : "Bạn là trợ lý AI trên bàn làm việc. Trả lời bằng tiếng Việt súc tích, rõ ràng, không markdown.";

    const reply = breakPrefix + await askAI(`${systemContext}\nNgười dùng: ${prompt}`, 220);
    logChat(SUPABASE_URL, SUPABASE_KEY, prompt, reply, "chat", mode).catch(() => {});
    return jsonReply({ intent: "chat", reply, audioAction: "speak" });

  } catch (err) {
    return Response.json({ error: err.message }, { status: 500, headers: corsHeaders });
  }
};

function sanitizeForTTS(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[*#_`~>\[\]]+/g, "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function detectNumberIndex(lower, maxLen) {
  if (lower.includes("1") || lower.includes("một") || lower.includes("đầu")) return 0;
  if (lower.includes("2") || lower.includes("hai")) return Math.min(1, maxLen - 1);
  if (lower.includes("3") || lower.includes("ba")) return Math.min(2, maxLen - 1);
  if (lower.includes("4") || lower.includes("bốn") || lower.includes("tư")) return Math.min(3, maxLen - 1);
  if (lower.includes("5") || lower.includes("năm") || lower.includes("cuối")) return Math.max(0, maxLen - 1);
  return 0;
}

function detectNewsIndex(lower, newsContext) {
  if (lower.includes("1") || lower.includes("một") || lower.includes("đầu")) return 0;
  if (lower.includes("2") || lower.includes("hai")) return 1;
  if (lower.includes("3") || lower.includes("ba")) return 2;
  if (lower.includes("4") || lower.includes("bốn") || lower.includes("tư")) return 3;
  if (lower.includes("5") || lower.includes("năm") || lower.includes("cuối")) return Math.min(4, newsContext.length - 1);
  for (let i = 0; i < newsContext.length; i++) {
    const words = (newsContext[i].title || "").toLowerCase().split(/\s+/).filter(w => w.length >= 4);
    if (words.some(w => lower.includes(w))) return i;
  }
  return 0;
}

async function fetchWeatherCached(city) {
  const key = city.toLowerCase();
  const cached = CACHE.weather.get(key);
  if (cached && Date.now() - cached.ts < 5 * 60 * 1000) return cached.text;
  try {
    const wRes = await fetchWithTimeout(`https://wttr.in/${encodeURIComponent(city)}?format=j1`, {}, 2500);
    const wJson = await wRes.json();
    const cur = wJson?.current_condition?.[0];
    if (cur) {
      const text = `Thời tiết tại ${city} khoảng ${cur.temp_C} độ C, độ ẩm ${cur.humidity} phần trăm, gió ${cur.windspeedKmph} km mỗi giờ.`;
      CACHE.weather.set(key, { ts: Date.now(), text });
      return text;
    }
  } catch (e) {}
  return "";
}

async function fetchUsdVndCached() {
  if (CACHE.fx.rateVnd > 0 && Date.now() - CACHE.fx.ts < 30 * 60 * 1000) return CACHE.fx.rateVnd;
  try {
    const res = await fetchWithTimeout("https://open.er-api.com/v6/latest/USD", {}, 2500);
    const data = await res.json();
    const vnd = Number(data?.rates?.VND || 0);
    if (vnd > 0) {
      CACHE.fx = { ts: Date.now(), rateVnd: vnd };
      return vnd;
    }
  } catch (e) {}
  return 0;
}

async function fetchLatestNewsItems(limit = 4) {
  if (CACHE.news.data.length >= limit && Date.now() - CACHE.news.ts < 2 * 60 * 1000) {
    return CACHE.news.data.slice(0, limit);
  }
  const feeds = [
    "https://vnexpress.net/rss/tin-moi-nhat.rss",
    "https://tuoitre.vn/rss/tin-moi-nhat.rss",
    "https://dantri.com.vn/rss/tin-moi-nhat.rss"
  ];
  const fetchOne = async (feedUrl) => {
    const res = await fetchWithTimeout(feedUrl, {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" }
    }, 2500);
    if (!res.ok) throw new Error("HTTP " + res.status);
    const xml = await res.text();
    const itemBlocks = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)].slice(0, 5);
    const items = itemBlocks.map(b => {
      const block = b[1];
      const title = (block.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i)?.[1] || "").trim();
      const link = (block.match(/<link>([\s\S]*?)<\/link>/i)?.[1] || "").trim();
      const rawDesc = (block.match(/<description>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/i)?.[1] || "").trim();
      const desc = rawDesc.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 180);
      return { title, link, desc };
    }).filter(x => x.title);
    if (items.length === 0) throw new Error("Empty feed");
    return items;
  };
  try {
    const items = await Promise.any(feeds.map(fetchOne));
    CACHE.news = { ts: Date.now(), data: items };
    return items.slice(0, limit);
  } catch (e) {
    return CACHE.news.data.slice(0, limit);
  }
}

async function fetchArticleBody(url) {
  if (!url) return "";
  try {
    const res = await fetchWithTimeout(url, {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" }
    }, 2200);
    if (!res.ok) return "";
    const html = await res.text();
    const paragraphs = [...html.matchAll(/<p[^>]*class="[^"]*Normal[^"]*"[^>]*>([\s\S]*?)<\/p>/gi)]
      .map(m => m[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim())
      .filter(t => t.length > 30);
    if (paragraphs.length > 0) return paragraphs.slice(0, 4).join(" ").slice(0, 900);
    const genericP = [...html.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)]
      .map(m => m[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim())
      .filter(t => t.length > 50);
    return genericP.slice(0, 3).join(" ").slice(0, 800);
  } catch (e) {
    return "";
  }
}

function buildSbHeaders(key, extra = {}) {
  const headers = { apikey: key, ...extra };
  if (key && key.startsWith("eyJ")) {
    headers.Authorization = `Bearer ${key}`;
  }
  return headers;
}

async function sbSelect(url, key, path) {
  if (!url || !key) return [];
  try {
    const r = await fetchWithTimeout(`${url}/rest/v1/${path}`, {
      headers: buildSbHeaders(key)
    }, 2500);
    const data = await r.json();
    return Array.isArray(data) ? data : [];
  } catch (e) {
    return [];
  }
}

async function sbRequest(url, key, path, method, payload = null) {
  if (!url || !key) return { ok: false, error: "Chưa cấu hình SUPABASE_URL hoặc SUPABASE_ANON_KEY" };
  try {
    const opts = {
      method,
      headers: buildSbHeaders(key, { "Content-Type": "application/json", Prefer: "return=minimal" })
    };
    if (payload) opts.body = JSON.stringify(payload);
    const res = await fetchWithTimeout(`${url}/rest/v1/${path}`, opts, 2500);
    if (!res.ok) {
      const errTxt = await res.text().catch(() => "");
      return { ok: false, error: `HTTP ${res.status} ${errTxt.slice(0, 80)}` };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function sbInsert(url, key, table, payload) {
  return sbRequest(url, key, table, "POST", payload);
}

async function logChat(url, key, user_query, ai_reply, intent, device_mode) {
  await sbInsert(url, key, "assistant_logs", { user_query, ai_reply, intent, device_mode });
}

async function fetchWithTimeout(url, options, ms = 5000) {
  const ctrl = new AbortController();
  const id = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(id);
  }
}

async function callAI({ groqKey, geminiKey, text, maxTokens = 260 }) {
  if (groqKey) {
    const groqModels = ["openai/gpt-oss-20b", "openai/gpt-oss-120b"];
    for (const model of groqModels) {
      try {
        const resp = await fetchWithTimeout("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${groqKey.trim()}`
          },
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: text }],
            temperature: 0.5,
            max_tokens: maxTokens
          })
        }, 4200);
        const data = await resp.json();
        const reply = data?.choices?.[0]?.message?.content;
        if (reply) return reply.trim();
        if (data?.error && resp.status !== 429 && resp.status !== 503) {
          return `Lỗi Groq (${resp.status}): ${data.error.message}`;
        }
      } catch (e) {}
    }
  }

  if (geminiKey) {
    const url = "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent";
    try {
      const resp = await fetchWithTimeout(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": geminiKey.trim()
        },
        body: JSON.stringify({ contents: [{ parts: [{ text }] }] })
      }, 4800);
      const data = await resp.json();
      if (data.error) return `Lỗi Gemini (${data.error.code}): ${data.error.message}`;
      const reply = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (reply) return reply;
    } catch (e) {
      return "Máy chủ AI đang phản hồi chậm, anh thử lại nhé.";
    }
  }

  return "Chưa cấu hình GROQ_API_KEY hoặc GEMINI_API_KEY trên Netlify.";
}
